import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_API_URL, DEFAULT_UPLOAD_URL, loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("uses the production hosts by default", () => {
    expect(loadConfig({ OCTOPIN_API_KEY: " opk_abc " })).toEqual({
      apiKey: "opk_abc",
      apiUrl: DEFAULT_API_URL,
      uploadUrl: DEFAULT_UPLOAD_URL,
      allowedDirs: [],
    });
  });

  it.each([undefined, "", "   "])("refuses a missing API key (%j)", (key) => {
    expect(() => loadConfig({ OCTOPIN_API_KEY: key })).toThrow(ConfigError);
    expect(() => loadConfig({ OCTOPIN_API_KEY: key })).toThrow(/octopin\.app\/app\/settings/);
  });

  it.each(["opk_SEC\nRET", "opk_ab cd", "\u201copk_abc\u201d", "opk_abc\u200b"])(
    "refuses a key with a stray character without repeating it (%j)",
    (key) => {
      const err = (() => {
        try {
          loadConfig({ OCTOPIN_API_KEY: key });
        } catch (e) {
          return e as Error;
        }
      })();
      expect(err).toBeInstanceOf(ConfigError);
      expect(err?.message).toContain("Copy the key again");
      expect(err?.message).not.toContain("opk_");
    },
  );

  it("sends uploads to a custom API host unless an upload host is given", () => {
    const local = loadConfig({ OCTOPIN_API_KEY: "k", OCTOPIN_API_URL: "http://localhost:4101/" });
    expect(local.apiUrl).toBe("http://localhost:4101");
    expect(local.uploadUrl).toBe("http://localhost:4101");

    const split = loadConfig({
      OCTOPIN_API_KEY: "k",
      OCTOPIN_API_URL: "https://api.example.test",
      OCTOPIN_UPLOAD_URL: "https://up.example.test//",
    });
    expect(split.uploadUrl).toBe("https://up.example.test");
  });

  it("refuses plain http for anything but a local host", () => {
    expect(() => loadConfig({ OCTOPIN_API_KEY: "k", OCTOPIN_API_URL: "http://api.octopin.app" })).toThrow(/https/);
    expect(() => loadConfig({ OCTOPIN_API_KEY: "k", OCTOPIN_UPLOAD_URL: "ftp://x.test" })).toThrow(/https/);
    expect(loadConfig({ OCTOPIN_API_KEY: "k", OCTOPIN_API_URL: "http://127.0.0.1:4101" }).apiUrl).toBe(
      "http://127.0.0.1:4101",
    );
  });

  it("refuses a value that is not a URL", () => {
    expect(() => loadConfig({ OCTOPIN_API_KEY: "k", OCTOPIN_API_URL: "not a url" })).toThrow(/not a valid URL/);
  });

  it("reads the allowed folders", () => {
    const config = loadConfig({ OCTOPIN_API_KEY: "k", OCTOPIN_ALLOWED_DIRS: "/tmp/a, /tmp/b/ ,," });
    expect(config.allowedDirs).toEqual([resolve("/tmp/a"), resolve("/tmp/b")]);
  });

  it.each(["", " , ", "relative/dir", "/"])("refuses to start with unusable allowed folders (%j)", (raw) => {
    expect(() => loadConfig({ OCTOPIN_API_KEY: "k", OCTOPIN_ALLOWED_DIRS: raw })).toThrow(ConfigError);
  });

  it.each([
    "https://user:pw@api.octopin.app",
    "https://api.octopin.app?x=1",
    "https://api.octopin.app/#frag",
    "http://localhost.evil.com",
    "http://localhost.",
  ])("refuses an address that is not a plain host (%s)", (url) => {
    expect(() => loadConfig({ OCTOPIN_API_KEY: "k", OCTOPIN_API_URL: url })).toThrow(ConfigError);
  });

  it("does not repeat a login from a bad address", () => {
    try {
      loadConfig({ OCTOPIN_API_KEY: "k", OCTOPIN_API_URL: "https://user:hunter2@api.octopin.app" });
    } catch (err) {
      expect((err as Error).message).not.toContain("hunter2");
      return;
    }
    throw new Error("expected a ConfigError");
  });

  it("keeps a path on a custom address", () => {
    expect(loadConfig({ OCTOPIN_API_KEY: "k", OCTOPIN_API_URL: "https://proxy.example.test/octopin/" }).apiUrl).toBe(
      "https://proxy.example.test/octopin",
    );
  });
});
