import { randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

/** Something to upload, read from the start each time it is opened (a retry opens it again). */
export interface UploadSource {
  size: number;
  open(): Readable;
}

export function bufferSource(bytes: Buffer): UploadSource {
  return { size: bytes.length, open: () => Readable.from([bytes]) };
}

interface StreamedBody {
  contentType: string;
  length: number;
  /** The body in order: fixed bytes and sources to stream. */
  parts: (Buffer | UploadSource)[];
}

const MAX_RESPONSE_BYTES = 1024 * 1024;
/** A list of 500 pins is well under 1 MB; anything near this is not an answer from Octopin. */
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60 * 1000;
const UPLOAD_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
/** How long to wait for an answer after the server closes the connection mid-upload. */
const EARLY_ANSWER_WAIT_MS = 1000;

/** The file on disk no longer has the size it was announced with. */
export class FileChangedError extends Error {
  constructor() {
    super("The file changed while it was being uploaded");
    this.name = "FileChangedError";
  }
}

export interface OctopinClientOptions {
  apiKey: string;
  apiUrl: string;
  uploadUrl: string;
  userAgent: string;
  fetch?: typeof fetch;
  /** Injected in tests so retries don't wait for real time. */
  sleep?: (ms: number) => Promise<void>;
}

export interface PinInfo {
  id: string;
  cid: string;
  filename: string;
  size: number;
  isDirectory: boolean;
  createdAt: string;
  urls: { ipfs: string; path: string };
}

export interface AccountInfo {
  email: string;
  plan: { id: string; label: string; priceUsdPerMonth: number };
  usage: {
    bytesUsed: number;
    quotaBytes: number;
    fileCount: number;
    maxFiles: number;
    maxFileSizeBytes: number;
  };
}

export interface UploadSession {
  sessionId: string;
  totalFiles: number;
  totalBytes: number;
}

export interface JobStatus {
  jobId: string;
  phase: string;
  current?: number;
  total?: number;
  result?: PinInfo;
  error?: { message: string; httpStatus: number; details?: unknown };
}

export interface PinRequestStatus {
  requestid: string;
  status: "queued" | "pinning" | "pinned" | "failed";
  created: string;
  pin: { cid: string; name?: string };
  info?: Record<string, string>;
}

export class OctopinError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "OctopinError";
  }
}

const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_WAIT_S = 30;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** fetch hides the real reason (refused, DNS, TLS) in `cause`; node:http puts it in `code`. */
function describeFailure(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message) return cause.message;
  const code = (err as NodeJS.ErrnoException).code;
  return err.message || code || err.name;
}

/** The first reason out of a zod `flatten()` result, which is what the API puts in `details` for a 422. */
function firstValidationIssue(details: unknown): string | undefined {
  if (!isRecord(details)) return undefined;
  if (Array.isArray(details.formErrors) && typeof details.formErrors[0] === "string") return details.formErrors[0];
  if (isRecord(details.fieldErrors)) {
    for (const issues of Object.values(details.fieldErrors)) {
      if (Array.isArray(issues) && typeof issues[0] === "string") return issues[0];
    }
  }
  return undefined;
}

function errorFromBody(status: number, body: unknown): OctopinError {
  const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
  // /api routes answer { error: { message, details } }, the Pinning Service API { error: { reason, details } }.
  let message =
    (typeof error?.message === "string" && error.message) ||
    (typeof error?.reason === "string" &&
      (typeof error.details === "string" ? `${error.reason}: ${error.details}` : error.reason)) ||
    `Octopin answered HTTP ${status}`;
  const issue = firstValidationIssue(error?.details);
  if (issue) message = `${message}: ${issue}`;
  return new OctopinError(message, status, error?.details);
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function multipartFile(source: UploadSource, filename: string): StreamedBody {
  const boundary = `----octopin-mcp-${randomBytes(12).toString("hex")}`;
  // Same escaping browsers use for a file name inside a quoted header value.
  const safeName = filename
    .replace(/\\/g, "%5C")
    .replace(/"/g, "%22")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
  // The server reads a plain filename as Latin-1, so a name with other characters also goes in the RFC 5987 form.
  const ascii = /^[\x20-\x7e]*$/.test(filename);
  const disposition = ascii
    ? `filename="${safeName}"`
    : `filename="${safeName.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeRfc5987(filename)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; ${disposition}\r\n` +
      "Content-Type: application/octet-stream\r\n\r\n",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    length: head.length + source.size + tail.length,
    parts: [head, source, tail],
  };
}

/** Parses a JSON answer without letting an oversized one fill memory. Anything unreadable comes back as null. */
async function readJson(res: Response): Promise<unknown> {
  if (!res.body) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_JSON_BYTES) {
        await res.body.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

function readResponse(res: IncomingMessage): Promise<Response> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_RESPONSE_BYTES) chunks.push(chunk);
    });
    res.on("error", reject);
    res.on("end", () => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      const status = res.statusCode ?? 502;
      // Response refuses a body on these statuses.
      const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
      resolve(new Response(body, { status, headers }));
    });
  });
}

/**
 * Sends a body straight from disk with a known Content-Length. fetch reads a
 * file-backed body into memory as fast as it can, which for a 5 GB upload
 * means gigabytes of RAM, so uploads go through node:http with backpressure.
 */
function sendStreamed(url: string, method: string, headers: Headers, body: StreamedBody): Promise<Response> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const outgoing: Record<string, string> = {};
    headers.forEach((value, name) => (outgoing[name] = value));
    outgoing["content-type"] = body.contentType;
    outgoing["content-length"] = String(body.length);

    let answered = false;
    let finished = false;
    let current: Readable | undefined;
    const req = send(target, { method, headers: outgoing }, (res) => {
      answered = true;
      current?.destroy();
      readResponse(res)
        .then(resolve, reject)
        // The server may answer (quota, size limit) before it has read the whole body: drop the rest.
        .finally(() => {
          if (!finished) req.destroy();
        });
    });
    req.setTimeout(UPLOAD_IDLE_TIMEOUT_MS, () => req.destroy(new Error("the upload stalled")));
    req.on("error", (err: NodeJS.ErrnoException) => {
      current?.destroy();
      if (answered) return;
      // A server that refuses an upload may close the connection while we are still writing. Its answer can
      // arrive just after the write error, and it is the answer the user needs to see.
      if (err.code === "EPIPE" || err.code === "ECONNRESET") {
        setTimeout(() => {
          if (!answered) reject(err);
        }, EARLY_ANSWER_WAIT_MS);
        return;
      }
      reject(err);
    });

    const writePart = (index: number): void => {
      if (answered) return;
      const part = body.parts[index];
      if (part === undefined) {
        finished = true;
        req.end();
        return;
      }
      if (Buffer.isBuffer(part)) {
        req.write(part);
        writePart(index + 1);
        return;
      }
      let sent = 0;
      const stream = part.open();
      current = stream;
      stream.on("data", (chunk: Buffer) => {
        sent += chunk.length;
        if (sent > part.size) req.destroy(new FileChangedError());
      });
      stream.on("error", (err) => req.destroy(err));
      stream.on("end", () => {
        if (sent !== part.size) req.destroy(new FileChangedError());
        else writePart(index + 1);
      });
      stream.pipe(req, { end: false });
    };
    writePart(0);
  });
}

export class OctopinClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: OctopinClientOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private async send(base: string, path: string, init: RequestInit, streamed?: StreamedBody): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.opts.apiKey}`);
    headers.set("User-Agent", this.opts.userAgent);

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        // A redirect is never followed: the API key must not travel to another host.
        res = streamed
          ? await sendStreamed(`${base}${path}`, init.method ?? "POST", headers, streamed)
          : await this.fetchImpl(`${base}${path}`, {
              ...init,
              headers,
              redirect: "manual",
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
      } catch (err) {
        if (err instanceof FileChangedError) throw new OctopinError(err.message, 400);
        if (err instanceof Error && err.name === "TimeoutError") {
          throw new OctopinError("Octopin did not answer within a minute", 0);
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (streamed && (code === "EPIPE" || code === "ECONNRESET")) {
          // A refusal sent just as the connection closed can be lost on the way, so say what it usually means.
          throw new OctopinError(
            "Octopin closed the connection during the upload. If it happens again, the file may be over your plan's limits (see get_account)",
            0,
          );
        }
        throw new OctopinError(`Could not reach Octopin (${describeFailure(err)})`, 0);
      }
      if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        await res.body?.cancel().catch(() => undefined);
        const retryAfter = Number(res.headers.get("retry-after"));
        const waitS = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, MAX_RETRY_WAIT_S) : 2;
        await this.sleep(waitS * 1000);
        continue;
      }
      const body = await readJson(res);
      if (!res.ok) throw errorFromBody(res.status, body);
      return body;
    }
  }

  /** /api routes wrap their payload as { ok, data }. */
  private async api<T>(base: string, path: string, init: RequestInit = {}, streamed?: StreamedBody): Promise<T> {
    const body = await this.send(base, path, init, streamed);
    if (!isRecord(body) || body.ok !== true) throw new OctopinError("Unexpected response from Octopin", 502);
    return body.data as T;
  }

  private json(method: string, payload: unknown): RequestInit {
    return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) };
  }

  uploadFile(file: UploadSource, filename: string): Promise<PinInfo> {
    return this.api<PinInfo>(this.opts.uploadUrl, "/api/upload", { method: "POST" }, multipartFile(file, filename));
  }

  createUploadSession(paths: string[], sizes: number[]): Promise<UploadSession> {
    return this.api<UploadSession>(this.opts.uploadUrl, "/api/upload-sessions", this.json("POST", { paths, sizes }));
  }

  async putSessionFile(sessionId: string, index: number, file: UploadSource): Promise<void> {
    await this.api(
      this.opts.uploadUrl,
      `/api/upload-sessions/${encodeURIComponent(sessionId)}/files/${index}`,
      { method: "PUT" },
      { contentType: "application/octet-stream", length: file.size, parts: [file] },
    );
  }

  async completeUploadSession(sessionId: string): Promise<string> {
    const data = await this.api<{ jobId: string }>(
      this.opts.uploadUrl,
      `/api/upload-sessions/${encodeURIComponent(sessionId)}/complete`,
      { method: "POST" },
    );
    return data.jobId;
  }

  async cancelUploadSession(sessionId: string): Promise<void> {
    await this.api(this.opts.uploadUrl, `/api/upload-sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  }

  getJob(jobId: string): Promise<JobStatus> {
    return this.api<JobStatus>(this.opts.uploadUrl, `/api/jobs/${encodeURIComponent(jobId)}`);
  }

  async listPins(): Promise<PinInfo[]> {
    const data = await this.api<{ pins?: unknown }>(this.opts.apiUrl, "/api/pins");
    if (!Array.isArray(data?.pins)) throw new OctopinError("Unexpected response from Octopin", 502);
    return data.pins as PinInfo[];
  }

  async deletePin(id: string): Promise<void> {
    await this.api(this.opts.apiUrl, `/api/pins/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  getAccount(): Promise<AccountInfo> {
    return this.api<AccountInfo>(this.opts.apiUrl, "/api/me");
  }

  async pinByCid(cid: string, name?: string): Promise<PinRequestStatus> {
    const body = await this.send(this.opts.apiUrl, "/psa/pins", this.json("POST", name ? { cid, name } : { cid }));
    return body as PinRequestStatus;
  }

  async getPinRequest(requestId: string): Promise<PinRequestStatus> {
    const body = await this.send(this.opts.apiUrl, `/psa/pins/${encodeURIComponent(requestId)}`, {});
    return body as PinRequestStatus;
  }
}
