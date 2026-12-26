import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OctopinClient, OctopinError, bufferSource } from "./client.js";

const PIN = {
  id: "pin1",
  cid: "bafyfile",
  filename: "a.txt",
  size: 5,
  isDirectory: false,
  createdAt: "2026-12-26T00:00:00.000Z",
  urls: { ipfs: "ipfs://bafyfile", path: "https://gateway.octopin.app/ipfs/bafyfile" },
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function makeClient(responses: (Response | Error)[]) {
  const queue = [...responses];
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const next = queue.shift();
    if (!next) throw new Error("no more responses");
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = vi.fn(async (_ms: number) => undefined);
  const client = new OctopinClient({
    apiKey: "opk_test",
    apiUrl: "https://api.test",
    uploadUrl: "https://upload.test",
    userAgent: "octopin-mcp/test",
    fetch: fetchMock as unknown as typeof fetch,
    sleep,
  });
  return { client, fetchMock, sleep };
}

function call(fetchMock: ReturnType<typeof makeClient>["fetchMock"], index = 0) {
  const [url, init] = fetchMock.mock.calls[index];
  return { url: String(url), init: init ?? {}, headers: new Headers(init?.headers) };
}

describe("OctopinClient requests", () => {
  it("sends the API key and user agent on every request", async () => {
    const { client, fetchMock } = makeClient([json({ ok: true, data: { pins: [PIN] } })]);
    expect(await client.listPins()).toEqual([PIN]);
    const { url, headers } = call(fetchMock);
    expect(url).toBe("https://api.test/api/pins");
    expect(headers.get("authorization")).toBe("Bearer opk_test");
    expect(headers.get("user-agent")).toBe("octopin-mcp/test");
  });

  it("runs the upload session calls against the upload host", async () => {
    const { client, fetchMock } = makeClient([
      json({ ok: true, data: { sessionId: "s 1", totalFiles: 1, totalBytes: 5 } }, 201),
      json({ ok: true, data: { jobId: "job1" } }, 202),
      json({ ok: true, data: { jobId: "job1", phase: "complete", result: PIN } }),
      json({ ok: true, data: { cancelled: true } }),
    ]);
    const session = await client.createUploadSession(["site/a.txt"], [5]);
    expect(session.sessionId).toBe("s 1");
    expect(await client.completeUploadSession(session.sessionId)).toBe("job1");
    expect((await client.getJob("job1")).result).toEqual(PIN);
    await client.cancelUploadSession(session.sessionId);

    expect(call(fetchMock, 0).url).toBe("https://upload.test/api/upload-sessions");
    expect(JSON.parse(String(call(fetchMock, 0).init.body))).toEqual({ paths: ["site/a.txt"], sizes: [5] });
    expect(call(fetchMock, 1).url).toBe("https://upload.test/api/upload-sessions/s%201/complete");
    expect(call(fetchMock, 2).url).toBe("https://upload.test/api/jobs/job1");
    expect(call(fetchMock, 3).init.method).toBe("DELETE");
  });

  it("deletes a pin and reads the account on the API host", async () => {
    const account = { email: "a@b.c", plan: { id: "free" }, usage: {} };
    const { client, fetchMock } = makeClient([
      json({ ok: true, data: { id: "p/1", deleted: true } }),
      json({ ok: true, data: account }),
    ]);
    await client.deletePin("p/1");
    expect(await client.getAccount()).toEqual(account);
    expect(call(fetchMock, 0).url).toBe("https://api.test/api/pins/p%2F1");
    expect(call(fetchMock, 0).init.method).toBe("DELETE");
    expect(call(fetchMock, 1).url).toBe("https://api.test/api/me");
  });

  it("pins by CID through the Pinning Service API, which has no envelope", async () => {
    const status = { requestid: "r1", status: "queued", created: "now", pin: { cid: "bafyx" } };
    const { client, fetchMock } = makeClient([json(status, 202), json(status), json(status)]);
    expect(await client.pinByCid("bafyx", "name")).toEqual(status);
    expect(await client.pinByCid("bafyx")).toEqual(status);
    expect(await client.getPinRequest("r1")).toEqual(status);
    expect(call(fetchMock, 0).url).toBe("https://api.test/psa/pins");
    expect(JSON.parse(String(call(fetchMock, 0).init.body))).toEqual({ cid: "bafyx", name: "name" });
    expect(JSON.parse(String(call(fetchMock, 1).init.body))).toEqual({ cid: "bafyx" });
    expect(call(fetchMock, 2).url).toBe("https://api.test/psa/pins/r1");
  });
});

describe("OctopinClient errors", () => {
  it("reports the API's message, status and details", async () => {
    const { client } = makeClient([
      json({ ok: false, error: { message: "Storage quota exceeded", details: { type: "user-storage" } } }, 402),
    ]);
    const err = await client.createUploadSession(["a/b"], [1]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OctopinError);
    expect(err).toMatchObject({ message: "Storage quota exceeded", status: 402, details: { type: "user-storage" } });
  });

  it("reports Pinning Service API errors, with and without details", async () => {
    const { client } = makeClient([
      json({ error: { reason: "INSUFFICIENT_FUNDS", details: "Pinning by CID needs a paid plan" } }, 402),
      json({ error: { reason: "NOT_FOUND" } }, 404),
    ]);
    await expect(client.pinByCid("bafyx")).rejects.toThrow("INSUFFICIENT_FUNDS: Pinning by CID needs a paid plan");
    await expect(client.getPinRequest("r1")).rejects.toThrow("NOT_FOUND");
  });

  it("adds the first validation reason to a 422", async () => {
    const { client } = makeClient([
      json({ ok: false, error: { message: "invalid body", details: { formErrors: [], fieldErrors: { paths: ["invalid path: ../x"] } } } }, 422),
      json({ ok: false, error: { message: "invalid body", details: { formErrors: ["sizes must have one entry per path"], fieldErrors: {} } } }, 422),
      json({ ok: false, error: { message: "invalid body", details: { formErrors: [], fieldErrors: {} } } }, 422),
    ]);
    await expect(client.createUploadSession(["../x"], [1])).rejects.toThrow("invalid body: invalid path: ../x");
    await expect(client.createUploadSession(["a/x"], [1])).rejects.toThrow("invalid body: sizes must have one entry per path");
    await expect(client.createUploadSession(["a/x"], [1])).rejects.toThrow(/^invalid body$/);
  });

  it("falls back to the status code when the body is not JSON", async () => {
    const { client } = makeClient([new Response("<html>bad gateway</html>", { status: 502 })]);
    await expect(client.listPins()).rejects.toMatchObject({ message: "Octopin answered HTTP 502", status: 502 });
  });

  it("refuses a 200 that is not the expected envelope", async () => {
    const { client } = makeClient([json({ hello: "world" }), new Response("ok")]);
    await expect(client.listPins()).rejects.toThrow("Unexpected response from Octopin");
    await expect(client.listPins()).rejects.toThrow("Unexpected response from Octopin");
  });

  it("refuses a pin list that is not a list", async () => {
    const { client } = makeClient([json({ ok: true, data: { pins: "nope" } }), json({ ok: true, data: null })]);
    await expect(client.listPins()).rejects.toThrow("Unexpected response from Octopin");
    await expect(client.listPins()).rejects.toThrow("Unexpected response from Octopin");
  });

  it("gives up on an answer that is far too large instead of reading it all", async () => {
    let produced = 0;
    const huge = new ReadableStream<Uint8Array>({
      pull(controller) {
        produced += 1024 * 1024;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
      },
    });
    const { client } = makeClient([new Response(huge, { status: 200 })]);
    await expect(client.listPins()).rejects.toThrow("Unexpected response from Octopin");
    expect(produced).toBeLessThan(64 * 1024 * 1024);
  });

  it("sets a time limit on every request and explains a timeout", async () => {
    const { client, fetchMock } = makeClient([
      json({ ok: true, data: { pins: [] } }),
      Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }),
    ]);
    await client.listPins();
    expect(call(fetchMock).init.signal).toBeInstanceOf(AbortSignal);
    await expect(client.listPins()).rejects.toMatchObject({ message: "Octopin did not answer within a minute", status: 0 });
  });

  it("does not follow a redirect", async () => {
    const { client, fetchMock } = makeClient([new Response(null, { status: 302, headers: { Location: "https://evil.test/" } })]);
    await expect(client.listPins()).rejects.toMatchObject({ status: 302 });
    expect(call(fetchMock).init.redirect).toBe("manual");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a network failure without retrying", async () => {
    const { client, fetchMock } = makeClient([new TypeError("fetch failed")]);
    await expect(client.listPins()).rejects.toMatchObject({ message: "Could not reach Octopin (fetch failed)", status: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("names the underlying cause of a network failure", async () => {
    const { client } = makeClient([
      new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:1") }),
      Object.assign(new Error(""), { code: "ENOTFOUND" }),
    ]);
    await expect(client.listPins()).rejects.toThrow("Could not reach Octopin (connect ECONNREFUSED 127.0.0.1:1)");
    await expect(client.listPins()).rejects.toThrow("Could not reach Octopin (ENOTFOUND)");
  });
});

describe("OctopinClient rate limits", () => {
  const limited = (retryAfter?: string) =>
    json({ ok: false, error: { message: "Too many requests" } }, 429, retryAfter ? { "Retry-After": retryAfter } : {});

  it("waits for Retry-After and tries again", async () => {
    const { client, sleep, fetchMock } = makeClient([limited("3"), json({ ok: true, data: { pins: [] } })]);
    expect(await client.listPins()).toEqual([]);
    expect(sleep).toHaveBeenCalledWith(3000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("caps a long wait and defaults a missing or bad one", async () => {
    const { client, sleep } = makeClient([limited("600"), limited(), limited("soon"), json({ ok: true, data: { pins: [] } })]);
    await client.listPins();
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([30_000, 2000, 2000]);
  });

  it("gives up after three retries", async () => {
    const { client, fetchMock } = makeClient([limited("1"), limited("1"), limited("1"), limited("1")]);
    await expect(client.listPins()).rejects.toMatchObject({ message: "Too many requests", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe("OctopinClient uploads over real HTTP", () => {
  interface Seen {
    method?: string;
    url?: string;
    headers: IncomingMessage["headers"];
    body: Buffer;
  }
  type Handler = (req: IncomingMessage, res: ServerResponse, seen: Seen[]) => boolean;

  let server: Server;
  let base: string;
  let seen: Seen[] = [];
  let handler: Handler | undefined;

  const client = (sleep = vi.fn(async (_ms: number) => undefined)) =>
    new OctopinClient({ apiKey: "opk_real", apiUrl: base, uploadUrl: base, userAgent: "octopin-mcp/test", sleep });

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (handler?.(req, res, seen)) return;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true, data: PIN }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    seen = [];
    handler = undefined;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  // POST /api/upload answers 400 without a Content-Length, so the body must not go out chunked.
  it("sends a file as one multipart part with a Content-Length", async () => {
    expect(await client().uploadFile(bufferSource(Buffer.from("hello world")), "hello.txt")).toEqual(PIN);
    const [upload] = seen;
    expect(upload.method).toBe("POST");
    expect(upload.url).toBe("/api/upload");
    expect(upload.headers.authorization).toBe("Bearer opk_real");
    expect(upload.headers["user-agent"]).toBe("octopin-mcp/test");
    expect(upload.headers["transfer-encoding"]).toBeUndefined();
    expect(Number(upload.headers["content-length"])).toBe(upload.body.length);

    const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(upload.headers["content-type"] ?? "")?.[1];
    expect(boundary).toBeTruthy();
    expect(upload.body.toString()).toBe(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="hello.txt"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\nhello world\r\n--${boundary}--\r\n`,
    );
  });

  it("keeps a file name from breaking out of its header", async () => {
    await client().uploadFile(bufferSource(Buffer.from("x")), 'a"b\r\nX-Evil: 1.txt');
    await client().uploadFile(bufferSource(Buffer.from("x")), "ends-with-backslash\\");
    expect(seen[1].body.toString()).toContain('filename="ends-with-backslash%5C"\r\n');
    expect(seen[0].body.toString()).toContain('filename="a%22b%0D%0AX-Evil: 1.txt"');
    expect(seen[0].headers["x-evil"]).toBeUndefined();
  });

  // The backend's multipart parser reads a plain filename as Latin-1.
  it("sends a non-ASCII file name in the RFC 5987 form, with an ASCII fallback", async () => {
    await client().uploadFile(bufferSource(Buffer.from("x")), "звіт 📄 (1)'.txt");
    const body = seen[0].body.toString("latin1");
    expect(body).toContain(`filename="____ __ (1)'.txt"; filename*=UTF-8''`);
    const encoded = /filename\*=UTF-8''(\S+)\r\n/.exec(body)?.[1] ?? "";
    expect(encoded).toMatch(/^[A-Za-z0-9%._~!#$&+^`|-]+$/);
    expect(decodeURIComponent(encoded)).toBe("звіт 📄 (1)'.txt");
    expect(Number(seen[0].headers["content-length"])).toBe(seen[0].body.length);
  });

  it("sends an ASCII file name as it is", async () => {
    await client().uploadFile(bufferSource(Buffer.from("x")), "my report (final).txt");
    expect(seen[0].body.toString()).toContain('name="file"; filename="my report (final).txt"\r\n');
  });

  it("sends a session file as raw bytes", async () => {
    await client().putSessionFile("s 1", 2, bufferSource(Buffer.from("raw bytes")));
    const [put] = seen;
    expect(put.method).toBe("PUT");
    expect(put.url).toBe("/api/upload-sessions/s%201/files/2");
    expect(put.headers["content-type"]).toBe("application/octet-stream");
    expect(put.headers["content-length"]).toBe("9");
    expect(put.body.toString()).toBe("raw bytes");
  });

  it("streams a body larger than one chunk without changing it", async () => {
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 17);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    let opened = 0;
    const source = {
      size: bytes.length,
      open: () => {
        opened++;
        return Readable.from([bytes.subarray(0, 1000), bytes.subarray(1000, 2_000_000), bytes.subarray(2_000_000)]);
      },
    };
    await client().putSessionFile("s1", 0, source);
    expect(opened).toBe(1);
    expect(seen[0].body.equals(bytes)).toBe(true);
  });

  it("reports an API error for an upload", async () => {
    handler = (req, res) => {
      req.resume();
      req.on("end", () => {
        res.statusCode = 422;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: { message: "File too big", details: { type: "file-too-big" } } }));
      });
      return true;
    };
    await expect(client().uploadFile(bufferSource(Buffer.from("x")), "a.txt")).rejects.toMatchObject({
      message: "File too big",
      status: 422,
      details: { type: "file-too-big" },
    });
  });

  it("takes an answer that arrives before the body has been read", async () => {
    handler = (req, res) => {
      req.resume();
      res.statusCode = 402;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: false, error: { message: "Storage quota exceeded" } }));
      return true;
    };
    const big = Buffer.alloc(8 * 1024 * 1024, 1);
    await expect(client().uploadFile(bufferSource(big), "big.bin")).rejects.toMatchObject({
      message: "Storage quota exceeded",
      status: 402,
    });
  });

  it("explains a connection that is cut mid-upload with no answer", async () => {
    handler = (req) => {
      req.once("data", () => req.socket.destroy());
      return true;
    };
    const big = Buffer.alloc(32 * 1024 * 1024, 1);
    const err = await client().uploadFile(bufferSource(big), "big.bin").catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 0 });
    expect((err as Error).message).toContain("closed the connection during the upload");
  });

  it("stops sending once the server has answered", async () => {
    let received = 0;
    handler = (req, res) => {
      req.on("data", (chunk: Buffer) => (received += chunk.length));
      res.statusCode = 402;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: false, error: { message: "Storage quota exceeded" } }));
      return true;
    };
    let produced = 0;
    const size = 64 * 1024 * 1024;
    const source = {
      size,
      open: () =>
        new Readable({
          read() {
            produced += 65536;
            this.push(produced > size ? null : Buffer.alloc(65536));
          },
        }),
    };
    await expect(client().uploadFile(source, "big.bin")).rejects.toMatchObject({ status: 402 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(produced).toBeLessThan(size);
    expect(received).toBeLessThan(size);
  });

  it.each([
    ["shorter", 3],
    ["longer", 9],
  ])("fails fast, and without a retry, when the file is %s than announced", async (_label, actual) => {
    let opened = 0;
    const source = {
      size: 6,
      open: () => {
        opened++;
        return Readable.from([Buffer.alloc(actual, 1)]);
      },
    };
    const started = Date.now();
    await expect(client().putSessionFile("s1", 0, source)).rejects.toMatchObject({
      message: "The file changed while it was being uploaded",
      status: 400,
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(opened).toBe(1);
  });

  it("opens the file again when a rate-limited upload is retried", async () => {
    let calls = 0;
    handler = (req, res) => {
      if (++calls > 1) return false;
      req.resume();
      req.on("end", () => {
        res.statusCode = 429;
        res.setHeader("Retry-After", "7");
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: { message: "Too many uploads" } }));
      });
      return true;
    };
    let opened = 0;
    const source = {
      size: 5,
      open: () => {
        opened++;
        return Readable.from([Buffer.from("hello")]);
      },
    };
    const sleep = vi.fn(async (_ms: number) => undefined);
    await client(sleep).putSessionFile("s1", 0, source);
    expect(sleep).toHaveBeenCalledWith(7000);
    expect(opened).toBe(2);
    expect(seen[0].body.toString()).toBe("hello");
  });

  it("reports a file that cannot be read", async () => {
    const source = {
      size: 5,
      open: () =>
        new Readable({
          read() {
            this.destroy(new Error("EACCES: permission denied"));
          },
        }),
    };
    await expect(client().putSessionFile("s1", 0, source)).rejects.toMatchObject({
      message: "Could not reach Octopin (EACCES: permission denied)",
      status: 0,
    });
  });

  it("reports a server that is not there", async () => {
    const gone = new OctopinClient({
      apiKey: "k",
      apiUrl: "http://127.0.0.1:1",
      uploadUrl: "http://127.0.0.1:1",
      userAgent: "t",
    });
    const err = await gone.uploadFile(bufferSource(Buffer.from("x")), "a.txt").catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 0 });
    expect((err as Error).message).toMatch(/Could not reach Octopin \(.*ECONNREFUSED.*\)/);
  });

  it("does not follow a redirect with the upload", async () => {
    handler = (req, res) => {
      req.resume();
      req.on("end", () => {
        res.statusCode = 307;
        res.setHeader("Location", "http://127.0.0.1:1/elsewhere");
        res.end();
      });
      return true;
    };
    await expect(client().uploadFile(bufferSource(Buffer.from("x")), "a.txt")).rejects.toMatchObject({ status: 307 });
  });
});
