#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { OctopinClient } from "./client.js";
import { ConfigError, loadConfig } from "./config.js";
import { createServer } from "./server.js";
import { VERSION } from "./version.js";

try {
  const config = loadConfig(process.env);
  const client = new OctopinClient({
    apiKey: config.apiKey,
    apiUrl: config.apiUrl,
    uploadUrl: config.uploadUrl,
    userAgent: `octopin-mcp/${VERSION}`,
  });
  serveStdio(() => createServer({ client, access: { allowedDirs: config.allowedDirs } }), {
    // stdout carries the protocol, so anything for a human goes to stderr.
    onerror: (err) => console.error(`octopin-mcp: ${err.message}`),
  });
  // The app that started this server closes stdin when it quits. Without this an upload in flight keeps the process alive.
  process.stdin.once("end", () => process.exit(0));
  process.stdin.once("close", () => process.exit(0));
} catch (err) {
  console.error(err instanceof ConfigError ? `octopin-mcp: ${err.message}` : err);
  process.exit(1);
}
