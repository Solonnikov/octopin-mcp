import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OctopinError, type AccountInfo, type JobStatus, type OctopinClient, type PinInfo, type UploadSource } from "./client.js";
import {
  MAX_CONTENT_BYTES,
  deletePin,
  getAccount,
  getPinStatus,
  guarded,
  listPins,
  pinCid,
  uploadContent,
  uploadFile,
  uploadFolder,
  type ToolContext,
} from "./tools.js";

function pin(overrides: Partial<PinInfo> = {}): PinInfo {
  return {
    id: "pin1",
    cid: "bafyfile",
    filename: "a.txt",
    size: 5,
    isDirectory: false,
    createdAt: "2026-12-26T00:00:00.000Z",
    urls: { ipfs: "ipfs://bafyfile", path: "https://gateway.octopin.app/ipfs/bafyfile" },
    ...overrides,
  };
}

function account(usage: Partial<AccountInfo["usage"]> = {}): AccountInfo {
  return {
    email: "dev@example.com",
    plan: { id: "free", label: "Free", priceUsdPerMonth: 0 },
    usage: {
      bytesUsed: 0,
      quotaBytes: 1024 ** 3,
      fileCount: 0,
      maxFiles: 500,
      maxFileSizeBytes: 25 * 1024 ** 2,
      ...usage,
    },
  };
}

function makeContext(allowedDirs: string[] = []) {
  const client = {
    uploadFile: vi.fn(async (_file: UploadSource, filename: string) => pin({ filename })),
    createUploadSession: vi.fn(async (paths: string[], sizes: number[]) => ({
      sessionId: "s1",
      totalFiles: paths.length,
      totalBytes: sizes.reduce((a, b) => a + b, 0),
    })),
    putSessionFile: vi.fn(async (_id: string, _index: number, _file: UploadSource) => undefined),
    completeUploadSession: vi.fn(async () => "job1"),
    cancelUploadSession: vi.fn(async () => undefined),
    getJob: vi.fn(
      async (): Promise<JobStatus> => ({
        jobId: "job1",
        phase: "complete",
        result: pin({ id: "folderpin", cid: "bafydir", filename: "site", isDirectory: true }),
      }),
    ),
    listPins: vi.fn(async (): Promise<PinInfo[]> => []),
    deletePin: vi.fn(async () => undefined),
    getAccount: vi.fn(async (): Promise<AccountInfo> => account()),
    pinByCid: vi.fn(),
    getPinRequest: vi.fn(),
  };
  const ctx: ToolContext = {
    client: client as unknown as OctopinClient,
    access: { allowedDirs },
    sleep: vi.fn(async () => undefined),
  };
  return { ctx, client };
}

async function read(source: UploadSource): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of source.open()) chunks.push(Buffer.from(chunk as Uint8Array));
  const bytes = Buffer.concat(chunks);
  expect(source.size).toBe(bytes.length);
  return bytes;
}

function textOf(result: { content: { text: string }[] }): string {
  return result.content.map((c) => c.text).join("\n");
}

let root: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "octopin-mcp-tools-")));
  await mkdir(join(root, "site/css"), { recursive: true });
  await mkdir(join(root, "empty"));
  await mkdir(join(root, "only-hidden"));
  await writeFile(join(root, "hello.txt"), "hello");
  await writeFile(join(root, "zero.txt"), "");
  await writeFile(join(root, ".env"), "SECRET=1");
  await writeFile(join(root, "site/index.html"), "<h1>hi</h1>");
  await writeFile(join(root, "site/css/style.css"), "body{}");
  await writeFile(join(root, "site/.DS_Store"), "x");
  await writeFile(join(root, "only-hidden/.hidden"), "x");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("guarded", () => {
  it("turns a thrown error into a tool error", async () => {
    const result = await guarded(async () => {
      throw new Error("boom");
    });
    expect(result).toEqual({ content: [{ type: "text", text: "boom" }], isError: true });
  });

  it("explains a rejected API key and a plan limit", async () => {
    const unauthorized = await guarded(async () => {
      throw new OctopinError("Unauthorized", 401);
    });
    expect(textOf(unauthorized)).toContain("https://octopin.app/app/settings");
    const quota = await guarded(async () => {
      throw new OctopinError("Storage quota exceeded", 402);
    });
    expect(textOf(quota)).toBe("Storage quota exceeded. Plans: https://octopin.app/pricing");
  });

  it("reports a value that is not an Error", async () => {
    const result = await guarded(async () => {
      throw "plain string";
    });
    expect(textOf(result)).toBe("plain string");
  });
});

describe("upload_file", () => {
  it("uploads the file under its own name and reports CID, link and pin id", async () => {
    const { ctx, client } = makeContext();
    const result = await uploadFile(ctx, { path: join(root, "hello.txt") });
    expect(result.isError).toBeUndefined();
    const [source, name] = client.uploadFile.mock.calls[0];
    expect(name).toBe("hello.txt");
    expect((await read(source)).toString()).toBe("hello");
    // A retry opens the file again from the start.
    expect((await read(source)).toString()).toBe("hello");
    expect(textOf(result)).toContain("CID: bafyfile");
    expect(textOf(result)).toContain("URL: https://gateway.octopin.app/ipfs/bafyfile");
    expect(textOf(result)).toContain("Pin id: pin1");
  });

  it("uses a given name, without path separators, and falls back when it is unusable", async () => {
    const { ctx, client } = makeContext();
    await uploadFile(ctx, { path: join(root, "hello.txt"), name: " reports/q4.txt " });
    expect(client.uploadFile.mock.calls[0][1]).toBe("reports-q4.txt");
    await uploadFile(ctx, { path: join(root, "hello.txt"), name: "   " });
    expect(client.uploadFile.mock.calls[1][1]).toBe("hello.txt");
    await uploadFile(ctx, { path: join(root, "hello.txt"), name: ".." });
    expect(client.uploadFile.mock.calls[2][1]).toBe("hello.txt");
    await uploadFile(ctx, { path: join(root, "hello.txt"), name: "x".repeat(400) });
    expect(client.uploadFile.mock.calls[3][1]).toHaveLength(255);
  });

  it.each([
    ["a folder", "site", /upload_folder/],
    ["an empty file", "zero.txt", /is empty/],
    ["a likely secret", ".env", /keys, passwords or private history/],
    ["a missing file", "nope.txt", /Nothing found/],
  ])("refuses %s without calling Octopin", async (_label, name, message) => {
    const { ctx, client } = makeContext();
    const result = await uploadFile(ctx, { path: join(root, name) });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(message);
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it("refuses a file outside the allowed folders", async () => {
    const { ctx, client } = makeContext([join(root, "site")]);
    const result = await uploadFile(ctx, { path: join(root, "hello.txt") });
    expect(result.isError).toBe(true);
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it("reports an API failure as a tool error", async () => {
    const { ctx, client } = makeContext();
    client.uploadFile.mockRejectedValueOnce(new OctopinError('File "hello.txt" exceeds per-file limit', 422));
    const result = await uploadFile(ctx, { path: join(root, "hello.txt") });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("exceeds per-file limit");
  });

  it.each([
    ["over the per-file limit", { maxFileSizeBytes: 4 }, "This file is 5 B. The Free plan allows files up to 4 B. Plans: https://octopin.app/pricing"],
    ["over the storage left", { bytesUsed: 1024 ** 3 - 2 }, "This file is 5 B, but only 2 B of the Free plan's 1.00 GB is free. Plans: https://octopin.app/pricing"],
    ["over the storage when usage is already past the quota", { bytesUsed: 2 * 1024 ** 3 }, "This file is 5 B, but only 0 B of the Free plan's 1.00 GB is free. Plans: https://octopin.app/pricing"],
    ["over the file count", { fileCount: 500 }, "The Free plan's limit of 500 files is reached. Plans: https://octopin.app/pricing"],
  ])("refuses a file that is %s before sending anything", async (_label, usage, message) => {
    const { ctx, client } = makeContext();
    client.getAccount.mockResolvedValueOnce(account(usage));
    const result = await uploadFile(ctx, { path: join(root, "hello.txt") });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(message);
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it("uploads a file that exactly fits every limit", async () => {
    const { ctx, client } = makeContext();
    client.getAccount.mockResolvedValueOnce(
      account({ maxFileSizeBytes: 5, bytesUsed: 1024 ** 3 - 5, fileCount: 499 }),
    );
    expect((await uploadFile(ctx, { path: join(root, "hello.txt") })).isError).toBeUndefined();
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
  });

  it("does not upload when the plan cannot be read", async () => {
    const { ctx, client } = makeContext();
    client.getAccount.mockRejectedValueOnce(new OctopinError("Unauthorized", 401));
    const result = await uploadFile(ctx, { path: join(root, "hello.txt") });
    expect(textOf(result)).toContain("rejected the API key");
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it("reads no more than the announced size from a file that has grown", async () => {
    const { ctx, client } = makeContext();
    const path = join(root, "growing.txt");
    await writeFile(path, "12345");
    await uploadFile(ctx, { path });
    const source = client.uploadFile.mock.calls[0][0];
    await writeFile(path, "1234567890");
    const chunks: Buffer[] = [];
    for await (const chunk of source.open()) chunks.push(Buffer.from(chunk as Uint8Array));
    expect(Buffer.concat(chunks).toString()).toBe("12345");
  });
});

describe("upload_content", () => {
  it("uploads text", async () => {
    const { ctx, client } = makeContext();
    const result = await uploadContent(ctx, { content: '{"name":"Peep #1"}', filename: "1.json" });
    const [source, name] = client.uploadFile.mock.calls[0];
    expect(name).toBe("1.json");
    expect((await read(source)).toString()).toBe('{"name":"Peep #1"}');
    expect(textOf(result)).toContain("Uploaded and pinned to IPFS.");
  });

  it("decodes base64", async () => {
    const { ctx, client } = makeContext();
    await uploadContent(ctx, { content: Buffer.from([0, 255, 16]).toString("base64"), filename: "a.bin", encoding: "base64" });
    expect([...(await read(client.uploadFile.mock.calls[0][0]))]).toEqual([0, 255, 16]);
  });

  it("accepts a data URL, line breaks and the URL-safe alphabet in base64", async () => {
    const { ctx, client } = makeContext();
    await uploadContent(ctx, { content: "data:image/png;base64,AP8Q", filename: "a.png", encoding: "base64" });
    await uploadContent(ctx, { content: "AP\n8Q\n", filename: "a.png", encoding: "base64" });
    await uploadContent(ctx, { content: "_-8=", filename: "a.bin", encoding: "base64" });
    expect([...(await read(client.uploadFile.mock.calls[0][0]))]).toEqual([0, 255, 16]);
    expect([...(await read(client.uploadFile.mock.calls[1][0]))]).toEqual([0, 255, 16]);
    expect([...(await read(client.uploadFile.mock.calls[2][0]))]).toEqual([255, 239]);
  });

  it.each(["not base64 at all!", "data:text/plain,hello", "AP8Q===", "AP8Q$"])(
    "refuses base64 it cannot read instead of pinning garbage (%j)",
    async (content) => {
      const { ctx, client } = makeContext();
      const result = await uploadContent(ctx, { content, filename: "a.bin", encoding: "base64" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("The content is not valid base64");
      expect(client.uploadFile).not.toHaveBeenCalled();
    },
  );

  it("refuses empty content, including base64 that decodes to nothing", async () => {
    const { ctx, client } = makeContext();
    const result = await uploadContent(ctx, { content: " \n ", filename: "a.bin", encoding: "base64" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("The content is empty");
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it("refuses content that does not fit the plan before sending anything", async () => {
    const { ctx, client } = makeContext();
    client.getAccount.mockResolvedValueOnce(account({ bytesUsed: 1024 ** 3 }));
    const result = await uploadContent(ctx, { content: "hello", filename: "a.txt" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("only 0 B of the Free plan's 1.00 GB is free");
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it("accepts content at the size limit and refuses one byte more", async () => {
    const { ctx, client } = makeContext();
    expect((await uploadContent(ctx, { content: "a".repeat(MAX_CONTENT_BYTES), filename: "big.txt" })).isError).toBeUndefined();
    const over = await uploadContent(ctx, { content: "a".repeat(MAX_CONTENT_BYTES + 1), filename: "big.txt" });
    expect(over.isError).toBe(true);
    expect(textOf(over)).toContain("upload_file");
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
  });
});

describe("upload_folder", () => {
  it("sends every file through an upload session and reports the folder pin", async () => {
    const { ctx, client } = makeContext();
    const result = await uploadFolder(ctx, { path: join(root, "site") });
    expect(result.isError).toBeUndefined();
    expect(client.createUploadSession).toHaveBeenCalledWith(["site/css/style.css", "site/index.html"], [6, 11]);
    expect(client.putSessionFile.mock.calls.map(([id, index]) => [id, index]).sort()).toEqual([
      ["s1", 0],
      ["s1", 1],
    ]);
    const first = client.putSessionFile.mock.calls.find(([, index]) => index === 0)!;
    expect((await read(first[2])).toString()).toBe("body{}");
    expect(client.completeUploadSession).toHaveBeenCalledWith("s1");
    expect(client.cancelUploadSession).not.toHaveBeenCalled();
    expect(textOf(result)).toContain("Uploaded 2 files as one folder");
    expect(textOf(result)).toContain("CID: bafydir");
    expect(textOf(result)).toContain("Left out 1 entry");
  });

  it("uses a given folder name and includes hidden files on request", async () => {
    const { ctx, client } = makeContext();
    await uploadFolder(ctx, { path: join(root, "site"), name: "my site", include_hidden: true });
    expect(client.createUploadSession.mock.calls[0][0]).toEqual([
      "my site/.DS_Store",
      "my site/css/style.css",
      "my site/index.html",
    ]);
  });

  it("uses the folder's own name when the given one is . or ..", async () => {
    const { ctx, client } = makeContext();
    await uploadFolder(ctx, { path: join(root, "site"), name: ".." });
    expect(client.createUploadSession.mock.calls[0][0]).toEqual(["site/css/style.css", "site/index.html"]);
  });

  it.each([
    ["a file", "hello.txt", /upload_file/],
    ["an empty folder", "empty", /No files to upload/],
    ["a folder with only hidden files", "only-hidden", /No files to upload/],
  ])("refuses %s without starting a session", async (_label, name, message) => {
    const { ctx, client } = makeContext();
    const result = await uploadFolder(ctx, { path: join(root, name) });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(message);
    expect(client.createUploadSession).not.toHaveBeenCalled();
  });

  it("refuses a folder whose paths are longer than the API accepts", async () => {
    const { ctx, client } = makeContext();
    // macOS caps a whole path at 1024 bytes, so the folder's given name supplies the rest.
    const deep = join(root, "deep");
    let dir = deep;
    for (let i = 0; i < 4; i++) dir = join(dir, "d".repeat(195));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "file.txt"), "x");
    expect((await uploadFolder(ctx, { path: deep, name: "n".repeat(200) })).isError).toBeUndefined();
    client.createUploadSession.mockClear();
    const result = await uploadFolder(ctx, { path: deep, name: "n".repeat(255) });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("longer than 1024 characters");
    expect(client.createUploadSession).not.toHaveBeenCalled();
  });

  it("uploads an empty file inside a folder", async () => {
    const { ctx, client } = makeContext();
    const dir = join(root, "with-empty");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "empty.txt"), "");
    const result = await uploadFolder(ctx, { path: dir });
    expect(result.isError).toBeUndefined();
    expect(client.createUploadSession).toHaveBeenCalledWith(["with-empty/empty.txt"], [0]);
    expect((await read(client.putSessionFile.mock.calls[0][2])).length).toBe(0);
  });

  it("reports a quota refusal and has no session to cancel", async () => {
    const { ctx, client } = makeContext();
    client.createUploadSession.mockRejectedValueOnce(new OctopinError("Storage quota exceeded", 402));
    const result = await uploadFolder(ctx, { path: join(root, "site") });
    expect(textOf(result)).toContain("https://octopin.app/pricing");
    expect(client.cancelUploadSession).not.toHaveBeenCalled();
  });

  it("retries a file after a server error, a network error or a rate limit, waiting in between", async () => {
    const { ctx, client } = makeContext();
    client.putSessionFile
      .mockRejectedValueOnce(new OctopinError("Upload failed", 500))
      .mockRejectedValueOnce(new OctopinError("Could not reach Octopin", 0))
      .mockRejectedValueOnce(new OctopinError("At most 6 files uploading at once", 429));
    const result = await uploadFolder(ctx, { path: join(root, "site") });
    expect(result.isError).toBeUndefined();
    expect(client.putSessionFile).toHaveBeenCalledTimes(5);
    expect(ctx.sleep).toHaveBeenCalledWith(3000);
  });

  it("cancels the session when a file keeps failing", async () => {
    const { ctx, client } = makeContext();
    client.putSessionFile.mockRejectedValue(new OctopinError("Upload failed", 500));
    const result = await uploadFolder(ctx, { path: join(root, "site") });
    expect(result.isError).toBe(true);
    expect(client.cancelUploadSession).toHaveBeenCalledWith("s1");
    expect(client.completeUploadSession).not.toHaveBeenCalled();
  });

  it("does not retry a file the server rejects", async () => {
    const { ctx, client } = makeContext();
    client.putSessionFile.mockRejectedValue(new OctopinError("Got 3 bytes, expected 6", 422));
    const result = await uploadFolder(ctx, { path: join(root, "only-hidden"), include_hidden: true });
    expect(textOf(result)).toContain("expected 6");
    expect(client.putSessionFile).toHaveBeenCalledTimes(1);
  });

  it("waits for the folder to be assembled", async () => {
    const { ctx, client } = makeContext();
    const done = await client.getJob();
    client.getJob
      .mockReset()
      .mockResolvedValueOnce({ jobId: "job1", phase: "queued" })
      .mockResolvedValueOnce({ jobId: "job1", phase: "pinning" })
      .mockResolvedValueOnce(done);
    const result = await uploadFolder(ctx, { path: join(root, "site") });
    expect(result.isError).toBeUndefined();
    expect(client.getJob).toHaveBeenCalledTimes(3);
    expect(ctx.sleep).toHaveBeenCalledTimes(2);
  });

  it("keeps waiting through a few failed status checks", async () => {
    const { ctx, client } = makeContext();
    const done = await client.getJob();
    client.getJob
      .mockReset()
      .mockRejectedValueOnce(new OctopinError("Could not reach Octopin", 0))
      .mockRejectedValueOnce(new OctopinError("Bad gateway", 502))
      .mockResolvedValueOnce({ jobId: "job1", phase: "pinning" })
      .mockRejectedValueOnce(new OctopinError("Could not reach Octopin", 0))
      .mockResolvedValueOnce(done);
    const result = await uploadFolder(ctx, { path: join(root, "site") });
    expect(result.isError).toBeUndefined();
    expect(client.cancelUploadSession).not.toHaveBeenCalled();
  });

  it("gives up after six failed status checks in a row, or one the server rejects", async () => {
    const { ctx, client } = makeContext();
    client.getJob.mockReset().mockRejectedValue(new OctopinError("Could not reach Octopin", 0));
    expect((await uploadFolder(ctx, { path: join(root, "site") })).isError).toBe(true);
    expect(client.getJob).toHaveBeenCalledTimes(6);

    client.getJob.mockReset().mockRejectedValue(new OctopinError("Job not found", 404));
    expect(textOf(await uploadFolder(ctx, { path: join(root, "site") }))).toBe("Job not found");
    expect(client.getJob).toHaveBeenCalledTimes(1);
  });

  it("reports a failed assembly and cancels the session", async () => {
    const { ctx, client } = makeContext();
    client.getJob.mockResolvedValueOnce({
      jobId: "job1",
      phase: "failed",
      error: { message: "This content is blocked", httpStatus: 403 },
    });
    const result = await uploadFolder(ctx, { path: join(root, "site") });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("This content is blocked");
    expect(client.cancelUploadSession).toHaveBeenCalledWith("s1");
  });

  it("gives up on a folder that is still being assembled after 30 minutes", async () => {
    const { ctx, client } = makeContext();
    client.getJob.mockResolvedValue({ jobId: "job1", phase: "pinning" });
    const start = Date.now();
    let polls = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => start + polls++ * 10 * 60 * 1000);
    try {
      const result = await uploadFolder(ctx, { path: join(root, "site") });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("still assembling");
    } finally {
      now.mockRestore();
    }
  });

  it("reports a failed job that carries no error", async () => {
    const { ctx, client } = makeContext();
    client.getJob.mockResolvedValueOnce({ jobId: "job1", phase: "failed" });
    expect(textOf(await uploadFolder(ctx, { path: join(root, "site") }))).toBe("Upload failed");
  });

  it("still reports the original failure when cancelling fails too", async () => {
    const { ctx, client } = makeContext();
    client.completeUploadSession.mockRejectedValueOnce(new OctopinError("1 file(s) not uploaded yet", 409));
    client.cancelUploadSession.mockRejectedValueOnce(new OctopinError("Upload session not found", 404));
    const result = await uploadFolder(ctx, { path: join(root, "site") });
    expect(textOf(result)).toBe("1 file(s) not uploaded yet");
  });
});

describe("pin_cid and get_pin_status", () => {
  const status = (s: string, extra: object = {}) => ({
    requestid: "r1",
    status: s,
    created: "2026-12-26T00:00:00.000Z",
    pin: { cid: "bafyx", name: "art" },
    ...extra,
  });

  it("queues a pin and points at get_pin_status", async () => {
    const { ctx, client } = makeContext();
    client.pinByCid.mockResolvedValueOnce(status("queued"));
    const result = await pinCid(ctx, { cid: " bafyx ", name: " art " });
    expect(client.pinByCid).toHaveBeenCalledWith("bafyx", "art");
    expect(textOf(result)).toContain("Status: queued");
    expect(textOf(result)).toContain("Request id: r1");
    expect(textOf(result)).toContain("get_pin_status");
  });

  it("sends no name when it is blank", async () => {
    const { ctx, client } = makeContext();
    client.pinByCid.mockResolvedValueOnce(status("queued"));
    await pinCid(ctx, { cid: "bafyx", name: "  " });
    expect(client.pinByCid).toHaveBeenCalledWith("bafyx", undefined);
  });

  it("explains that a free plan cannot pin by CID", async () => {
    const { ctx, client } = makeContext();
    client.pinByCid.mockRejectedValueOnce(new OctopinError("INSUFFICIENT_FUNDS: Pinning by CID needs a paid plan", 402));
    const result = await pinCid(ctx, { cid: "bafyx" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("https://octopin.app/pricing");
  });

  it("shows the link once pinned and the reason when failed", async () => {
    const { ctx, client } = makeContext();
    client.getPinRequest
      .mockResolvedValueOnce(status("pinned"))
      .mockResolvedValueOnce(status("failed", { info: { status_details: "content not found" } }))
      .mockResolvedValueOnce(status("failed"));
    expect(textOf(await getPinStatus(ctx, { request_id: " r1 " }))).toContain("URL: https://gateway.octopin.app/ipfs/bafyx");
    expect(client.getPinRequest).toHaveBeenCalledWith("r1");
    expect(textOf(await getPinStatus(ctx, { request_id: "r1" }))).toContain("Reason: content not found");
    expect(textOf(await getPinStatus(ctx, { request_id: "r1" }))).not.toContain("Reason");
  });
});

describe("list_pins", () => {
  const many = Array.from({ length: 150 }, (_, i) => pin({ id: `p${i}`, cid: `bafy${i}`, filename: `File-${i}.png` }));

  it("says so when the account has no pins", async () => {
    const { ctx } = makeContext();
    expect(textOf(await listPins(ctx, {}))).toBe("This account has no pins yet.");
  });

  it("shows 20 by default and says how many there are", async () => {
    const { ctx, client } = makeContext();
    client.listPins.mockResolvedValueOnce(many);
    const out = textOf(await listPins(ctx, {}));
    expect(out).toContain("Showing the newest 20 of 150 pins.");
    expect(out.match(/Pin id:/g)).toHaveLength(20);
  });

  it("keeps the limit between 1 and 100", async () => {
    const { ctx, client } = makeContext();
    client.listPins.mockResolvedValue(many);
    expect(textOf(await listPins(ctx, { limit: 500 })).match(/Pin id:/g)).toHaveLength(100);
    expect(textOf(await listPins(ctx, { limit: 0 })).match(/Pin id:/g)).toHaveLength(1);
  });

  it("filters by name, ignoring case, or by exact CID", async () => {
    const { ctx, client } = makeContext();
    client.listPins.mockResolvedValue(many);
    const byName = textOf(await listPins(ctx, { query: " file-14" }));
    expect(byName).toContain("11 pins, newest first.");
    const byCid = textOf(await listPins(ctx, { query: "BAFY7" }));
    expect(byCid).toContain("1 pin, newest first.");
    expect(byCid).toContain("Name: File-7.png");
    expect(textOf(await listPins(ctx, { query: "nothing" }))).toBe('No pins match "nothing".');
  });
});

describe("delete_pin", () => {
  it("deletes by pin id", async () => {
    const { ctx, client } = makeContext();
    const result = await deletePin(ctx, { id: " pin1 " });
    expect(client.deletePin).toHaveBeenCalledWith("pin1");
    expect(textOf(result)).toContain("Deleted pin pin1.");
  });

  it("reports a pin that does not exist", async () => {
    const { ctx, client } = makeContext();
    client.deletePin.mockRejectedValueOnce(new OctopinError("Pin not found", 404));
    const result = await deletePin(ctx, { id: "nope" });
    expect(result).toEqual({ content: [{ type: "text", text: "Pin not found" }], isError: true });
  });
});

describe("get_account", () => {
  it("shows plan and usage", async () => {
    const { ctx, client } = makeContext();
    client.getAccount.mockResolvedValueOnce({
      email: "dev@example.com",
      plan: { id: "hobby", label: "Hobby", priceUsdPerMonth: 5 },
      usage: {
        bytesUsed: 1024 ** 3,
        quotaBytes: 25 * 1024 ** 3,
        fileCount: 1200,
        maxFiles: 50_000,
        maxFileSizeBytes: 500 * 1024 ** 2,
      },
    });
    expect(textOf(await getAccount(ctx))).toBe(
      [
        "Account: dev@example.com",
        "Plan: Hobby",
        "Storage: 1.00 GB of 25.0 GB used",
        "Files: 1,200 of 50,000",
        "Largest file allowed: 500 MB",
      ].join("\n"),
    );
  });

  it("reports a rejected key", async () => {
    const { ctx, client } = makeContext();
    client.getAccount.mockRejectedValueOnce(new OctopinError("Unauthorized", 401));
    const result = await getAccount(ctx);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("rejected the API key");
  });
});
