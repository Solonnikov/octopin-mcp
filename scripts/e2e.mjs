// Manual end-to-end check: starts the built server over stdio and runs every
// tool against a real Octopin backend. Everything it uploads is deleted again.
//
//   npm run build
//   OCTOPIN_API_KEY=opk_... OCTOPIN_API_URL=http://localhost:4101 node scripts/e2e.mjs
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

if (!process.env.OCTOPIN_API_KEY) {
  console.error("Set OCTOPIN_API_KEY (and OCTOPIN_API_URL for a local backend)");
  process.exit(1);
}

const dir = await mkdtemp(join(tmpdir(), "octopin-mcp-e2e-"));
const stamp = Date.now();
await mkdir(join(dir, "site/css"), { recursive: true });
await writeFile(join(dir, "hello.txt"), `hello from octopin-mcp ${stamp}\n`);
await writeFile(join(dir, "site/index.html"), `<h1>octopin-mcp ${stamp}</h1>\n`);
await writeFile(join(dir, "site/css/style.css"), "body { color: teal }\n");
await writeFile(join(dir, "site/.env"), "SECRET=1\n");

const client = new Client({ name: "octopin-mcp-e2e", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: { ...process.env },
  }),
);

let failed = false;
const pinIds = [];

async function call(name, args, expectError = false) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content.map((part) => part.text).join("\n");
  const ok = Boolean(result.isError) === expectError;
  if (!ok) failed = true;
  console.log(`\n${ok ? "PASS" : "FAIL"} ${name} ${JSON.stringify(args)}\n${text.replace(/^/gm, "    ")}`);
  const id = /Pin id: (\S+)/.exec(text)?.[1];
  if (id && name.startsWith("upload")) pinIds.push(id);
  return text;
}

try {
  await call("get_account", {});
  await call("upload_file", { path: join(dir, "hello.txt") });
  await call("upload_content", { content: JSON.stringify({ name: `e2e ${stamp}` }), filename: "metadata.json" });
  const folder = await call("upload_folder", { path: join(dir, "site"), name: `e2e-site-${stamp}` });
  if (!folder.includes("Left out 1 entry")) {
    failed = true;
    console.log("FAIL upload_folder did not leave out .env");
  }
  await call("list_pins", { query: `e2e-site-${stamp}` });
  await call("upload_file", { path: join(dir, "site/.env") }, true);
  await call("upload_file", { path: "relative.txt" }, true);
  await call("delete_pin", { id: "does-not-exist" }, true);
} finally {
  for (const id of pinIds) await call("delete_pin", { id });
  await client.close();
  await rm(dir, { recursive: true, force: true });
}

console.log(failed ? "\nSome checks failed" : "\nAll checks passed");
process.exit(failed ? 1 : 0);
