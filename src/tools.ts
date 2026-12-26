import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { Readable } from "node:stream";
import {
  OctopinError,
  bufferSource,
  type OctopinClient,
  type PinInfo,
  type PinRequestStatus,
  type UploadSource,
} from "./client.js";
import { FileAccessError, listFolder, resolveForUpload, type FileAccess, type FolderFile } from "./files.js";
import { describePin, formatBytes } from "./format.js";

export const MAX_CONTENT_BYTES = 5 * 1024 * 1024;
export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 100;

const PARALLEL_FILE_UPLOADS = 4;
const FILE_ATTEMPTS = 5;
const FILE_RETRY_WAIT_MS = 3000;
const JOB_POLL_MS = 1000;
const JOB_TIMEOUT_MS = 30 * 60 * 1000;
const JOB_POLL_FAILURES_ALLOWED = 5;
const MAX_NAME_LENGTH = 255;
/** The API's limit on one path inside a folder, the folder's own name included. */
const MAX_FOLDER_PATH_LENGTH = 1024;

/** Worth another try: no answer, a server error, or a rate limit. */
function isTransient(err: unknown): boolean {
  return !(err instanceof OctopinError) || err.status === 0 || err.status === 429 || err.status >= 500;
}

function sleeper(ctx: ToolContext): (ms: number) => Promise<void> {
  return ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

export interface ToolContext {
  client: OctopinClient;
  access: FileAccess;
  /** Injected in tests so polling doesn't wait for real time. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

function text(message: string): ToolResult {
  return { content: [{ type: "text", text: message }] };
}

function failure(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function explain(err: unknown): string {
  if (err instanceof FileAccessError) return err.message;
  if (err instanceof OctopinError) {
    if (err.status === 401) return "Octopin rejected the API key. Create a new one at https://octopin.app/app/settings";
    if (err.status === 402) return `${err.message}. Plans: https://octopin.app/pricing`;
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Runs a tool body and reports any failure to the model as a tool error instead of a protocol error. */
export async function guarded(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    return failure(explain(err));
  }
}

function fileSource(path: string, size: number): UploadSource {
  // Reading stops at the announced size, so a file that grows meanwhile cannot overrun the request.
  return { size, open: () => (size === 0 ? Readable.from([]) : createReadStream(path, { end: size - 1 })) };
}

function cleanName(name: string | undefined, fallback: string): string {
  const cleaned = (name ?? "")
    .trim()
    .replace(/[\\/]+/g, "-")
    .slice(0, MAX_NAME_LENGTH);
  // "." and ".." are not names the API accepts for a file or a folder.
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}

const DATA_URL_PREFIX = /^data:[^,]*;base64,/i;

/** Buffer.from(x, "base64") never fails, it just drops what it cannot read, so the input is checked first. */
function decodeBase64(content: string): Buffer | null {
  const compact = content.replace(DATA_URL_PREFIX, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(compact)) return null;
  return Buffer.from(compact, "base64");
}

/**
 * Checks a single-file upload against the plan before any bytes are sent. The
 * server makes the same checks, but it answers while the body is still on its
 * way, and an answer sent as the connection closes does not always arrive.
 */
async function refusalBeforeUpload(ctx: ToolContext, size: number): Promise<string | null> {
  const { plan, usage } = await ctx.client.getAccount();
  if (size > usage.maxFileSizeBytes) {
    return `This file is ${formatBytes(size)}. The ${plan.label} plan allows files up to ${formatBytes(usage.maxFileSizeBytes)}. Plans: https://octopin.app/pricing`;
  }
  if (usage.bytesUsed + size > usage.quotaBytes) {
    return `This file is ${formatBytes(size)}, but only ${formatBytes(Math.max(0, usage.quotaBytes - usage.bytesUsed))} of the ${plan.label} plan's ${formatBytes(usage.quotaBytes)} is free. Plans: https://octopin.app/pricing`;
  }
  if (usage.fileCount + 1 > usage.maxFiles) {
    return `The ${plan.label} plan's limit of ${usage.maxFiles.toLocaleString("en-US")} files is reached. Plans: https://octopin.app/pricing`;
  }
  return null;
}

export function uploadFile(ctx: ToolContext, args: { path: string; name?: string }): Promise<ToolResult> {
  return guarded(async () => {
    const path = await resolveForUpload(args.path, ctx.access);
    const stats = await stat(path);
    if (stats.isDirectory()) return failure(`${path} is a folder. Use upload_folder for it`);
    if (!stats.isFile()) return failure(`${path} is not a regular file`);
    if (stats.size === 0) return failure(`${path} is empty`);
    const refusal = await refusalBeforeUpload(ctx, stats.size);
    if (refusal) return failure(refusal);
    const pin = await ctx.client.uploadFile(fileSource(path, stats.size), cleanName(args.name, basename(path)));
    return text(`Uploaded and pinned to IPFS.\n${describePin(pin)}`);
  });
}

export function uploadContent(
  ctx: ToolContext,
  args: { content: string; filename: string; encoding?: "utf8" | "base64" },
): Promise<ToolResult> {
  return guarded(async () => {
    const bytes = args.encoding === "base64" ? decodeBase64(args.content) : Buffer.from(args.content, "utf8");
    if (!bytes) return failure("The content is not valid base64");
    if (bytes.length === 0) return failure("The content is empty");
    if (bytes.length > MAX_CONTENT_BYTES) {
      return failure(
        `The content is ${formatBytes(bytes.length)}, over the ${formatBytes(MAX_CONTENT_BYTES)} limit for upload_content. Save it to a file and use upload_file`,
      );
    }
    const refusal = await refusalBeforeUpload(ctx, bytes.length);
    if (refusal) return failure(refusal);
    const pin = await ctx.client.uploadFile(bufferSource(bytes), cleanName(args.filename, "untitled"));
    return text(`Uploaded and pinned to IPFS.\n${describePin(pin)}`);
  });
}

async function sendFolderFiles(ctx: ToolContext, sessionId: string, files: FolderFile[]): Promise<void> {
  const sleep = sleeper(ctx);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < files.length) {
      const index = next++;
      for (let attempt = 1; ; attempt++) {
        try {
          await ctx.client.putSessionFile(sessionId, index, fileSource(files[index].absolutePath, files[index].size));
          break;
        } catch (err) {
          if (!isTransient(err) || attempt >= FILE_ATTEMPTS) throw err;
          await sleep(FILE_RETRY_WAIT_MS * attempt);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL_FILE_UPLOADS, files.length) }, worker));
}

async function waitForJob(ctx: ToolContext, jobId: string): Promise<PinInfo> {
  const sleep = sleeper(ctx);
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  let failures = 0;
  for (;;) {
    let job;
    try {
      job = await ctx.client.getJob(jobId);
      failures = 0;
    } catch (err) {
      // The folder is being pinned on the server whatever happens to one status request.
      if (!isTransient(err) || ++failures > JOB_POLL_FAILURES_ALLOWED) throw err;
      await sleep(JOB_POLL_MS);
      continue;
    }
    if (job.phase === "complete" && job.result) return job.result;
    if (job.phase === "failed") {
      throw new OctopinError(job.error?.message ?? "Upload failed", job.error?.httpStatus ?? 500, job.error?.details);
    }
    if (Date.now() > deadline) throw new OctopinError("Octopin is still assembling the folder. Check list_pins later", 504);
    await sleep(JOB_POLL_MS);
  }
}

export function uploadFolder(
  ctx: ToolContext,
  args: { path: string; name?: string; include_hidden?: boolean },
): Promise<ToolResult> {
  return guarded(async () => {
    const root = await resolveForUpload(args.path, ctx.access);
    if (!(await stat(root)).isDirectory()) return failure(`${root} is not a folder. Use upload_file for it`);

    const listing = await listFolder(root, { includeHidden: args.include_hidden === true });
    if (listing.files.length === 0) return failure(`No files to upload in ${root}`);

    // The server drops the shared top folder and names the pin after it.
    const folderName = cleanName(args.name, basename(root) || "folder");
    const tooLong = listing.files.find((file) => folderName.length + 1 + file.relativePath.length > MAX_FOLDER_PATH_LENGTH);
    if (tooLong) {
      return failure(
        `The path ${tooLong.relativePath.slice(0, 80)}... is longer than ${MAX_FOLDER_PATH_LENGTH} characters, which Octopin does not accept`,
      );
    }
    const session = await ctx.client.createUploadSession(
      listing.files.map((file) => `${folderName}/${file.relativePath}`),
      listing.files.map((file) => file.size),
    );

    let pin: PinInfo;
    try {
      await sendFolderFiles(ctx, session.sessionId, listing.files);
      pin = await waitForJob(ctx, await ctx.client.completeUploadSession(session.sessionId));
    } catch (err) {
      await ctx.client.cancelUploadSession(session.sessionId).catch(() => undefined);
      throw err;
    }

    const lines = [
      `Uploaded ${listing.files.length} file${listing.files.length === 1 ? "" : "s"} as one folder and pinned it to IPFS.`,
      describePin(pin),
    ];
    if (listing.skipped > 0) {
      lines.push(
        `Left out ${listing.skipped} entr${listing.skipped === 1 ? "y" : "ies"} (hidden files, node_modules, links or likely secrets).`,
      );
    }
    return text(lines.join("\n"));
  });
}

function describePinRequest(status: PinRequestStatus): string {
  const lines = [`Status: ${status.status}`, `CID: ${status.pin.cid}`];
  if (status.pin.name) lines.push(`Name: ${status.pin.name}`);
  lines.push(`Request id: ${status.requestid}`);
  if (status.status === "failed" && status.info?.status_details) lines.push(`Reason: ${status.info.status_details}`);
  if (status.status === "pinned") lines.push(`URL: https://gateway.octopin.app/ipfs/${status.pin.cid}`);
  if (status.status === "queued" || status.status === "pinning") {
    lines.push("Octopin is fetching the content from the IPFS network. Check again with get_pin_status.");
  }
  return lines.join("\n");
}

export function pinCid(ctx: ToolContext, args: { cid: string; name?: string }): Promise<ToolResult> {
  return guarded(async () => text(describePinRequest(await ctx.client.pinByCid(args.cid.trim(), args.name?.trim() || undefined))));
}

export function getPinStatus(ctx: ToolContext, args: { request_id: string }): Promise<ToolResult> {
  return guarded(async () => text(describePinRequest(await ctx.client.getPinRequest(args.request_id.trim()))));
}

export function listPins(ctx: ToolContext, args: { query?: string; limit?: number }): Promise<ToolResult> {
  return guarded(async () => {
    const all = await ctx.client.listPins();
    const query = args.query?.trim().toLowerCase();
    const matching = query
      ? all.filter((pin) => pin.filename.toLowerCase().includes(query) || pin.cid.toLowerCase() === query)
      : all;
    const limit = Math.min(Math.max(args.limit ?? DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
    const shown = matching.slice(0, limit);
    if (shown.length === 0) return text(query ? `No pins match "${args.query}".` : "This account has no pins yet.");
    const header =
      matching.length > shown.length
        ? `Showing the newest ${shown.length} of ${matching.length} pins.`
        : `${shown.length} pin${shown.length === 1 ? "" : "s"}, newest first.`;
    return text([header, ...shown.map(describePin)].join("\n\n"));
  });
}

export function deletePin(ctx: ToolContext, args: { id: string }): Promise<ToolResult> {
  return guarded(async () => {
    await ctx.client.deletePin(args.id.trim());
    return text(`Deleted pin ${args.id.trim()}. Octopin no longer stores or serves it.`);
  });
}

export function getAccount(ctx: ToolContext): Promise<ToolResult> {
  return guarded(async () => {
    const account = await ctx.client.getAccount();
    const { usage } = account;
    return text(
      [
        `Account: ${account.email}`,
        `Plan: ${account.plan.label}`,
        `Storage: ${formatBytes(usage.bytesUsed)} of ${formatBytes(usage.quotaBytes)} used`,
        `Files: ${usage.fileCount.toLocaleString("en-US")} of ${usage.maxFiles.toLocaleString("en-US")}`,
        `Largest file allowed: ${formatBytes(usage.maxFileSizeBytes)}`,
      ].join("\n"),
    );
  });
}
