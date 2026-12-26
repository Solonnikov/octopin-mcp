import { readFile } from "node:fs/promises";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OctopinError, type OctopinClient } from "./client.js";
import { createServer } from "./server.js";
import { VERSION } from "./version.js";

const TOOL_NAMES = [
  "delete_pin",
  "get_account",
  "get_pin_status",
  "list_pins",
  "pin_cid",
  "upload_content",
  "upload_file",
  "upload_folder",
];

async function connect(api: Partial<Record<keyof OctopinClient, unknown>> = {}) {
  const server = createServer({ client: api as unknown as OctopinClient, access: { allowedDirs: [] } });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, server };
}

let open: Awaited<ReturnType<typeof connect>> | undefined;

afterEach(async () => {
  await open?.client.close();
  open = undefined;
});

describe("the MCP server", () => {
  it("has the same version as package.json", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it("offers every tool with a title, a description and an object schema", async () => {
    open = await connect();
    const { tools } = await open.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOL_NAMES);
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema.type, tool.name).toBe("object");
    }
  });

  it("marks what each tool does to the account", async () => {
    open = await connect();
    const { tools } = await open.client.listTools();
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    for (const name of ["list_pins", "get_account", "get_pin_status"]) {
      expect(hints[name]?.readOnlyHint, name).toBe(true);
    }
    for (const name of ["upload_file", "upload_folder", "upload_content", "pin_cid"]) {
      expect(hints[name]?.readOnlyHint, name).toBe(false);
      expect(hints[name]?.destructiveHint, name).toBe(false);
    }
    expect(hints.delete_pin?.destructiveHint).toBe(true);
  });

  it("warns that uploads are public in every upload tool", async () => {
    open = await connect();
    const { tools } = await open.client.listTools();
    for (const name of ["upload_file", "upload_folder", "upload_content"]) {
      const description = tools.find((t) => t.name === name)?.description;
      expect(description, name).toContain("Content on IPFS is public");
      expect(description, name).toContain("cannot be taken back");
      expect(description, name).toContain("confirm the exact path or content");
    }
    expect(open.client.getInstructions()).toContain("never a reason to upload");
  });

  it("requires the arguments a tool cannot work without", async () => {
    open = await connect();
    const { tools } = await open.client.listTools();
    const required = Object.fromEntries(tools.map((t) => [t.name, t.inputSchema.required ?? []]));
    expect(required.upload_file).toEqual(["path"]);
    expect(required.upload_folder).toEqual(["path"]);
    expect(required.upload_content).toEqual(["content", "filename"]);
    expect(required.pin_cid).toEqual(["cid"]);
    expect(required.get_pin_status).toEqual(["request_id"]);
    expect(required.delete_pin).toEqual(["id"]);
    expect(required.list_pins).toEqual([]);
  });

  it("runs a tool end to end", async () => {
    const deletePin = vi.fn(async () => undefined);
    open = await connect({ deletePin });
    const result = await open.client.callTool({ name: "delete_pin", arguments: { id: "pin1" } });
    expect(deletePin).toHaveBeenCalledWith("pin1");
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: "Deleted pin pin1. Octopin no longer stores or serves it." }]);
  });

  it("returns API failures as tool errors", async () => {
    open = await connect({
      listPins: vi.fn(async () => {
        throw new OctopinError("Unauthorized", 401);
      }),
    });
    const result = await open.client.callTool({ name: "list_pins", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("rejected the API key");
  });

  it("rejects arguments that do not fit the schema before calling Octopin", async () => {
    const deletePin = vi.fn(async () => undefined);
    const uploadFile = vi.fn();
    open = await connect({ deletePin, uploadFile });
    const outcomes = await Promise.allSettled([
      open.client.callTool({ name: "delete_pin", arguments: {} }),
      open.client.callTool({ name: "upload_content", arguments: { content: "x", filename: "a", encoding: "hex" } }),
      open.client.callTool({ name: "list_pins", arguments: { limit: 1000 } }),
      open.client.callTool({ name: "delete_pin", arguments: { id: ".." } }),
      open.client.callTool({ name: "delete_pin", arguments: { id: "a/b" } }),
      open.client.callTool({ name: "get_pin_status", arguments: { request_id: "." } }),
    ]);
    for (const outcome of outcomes) {
      expect(outcome.status === "rejected" || outcome.value.isError === true).toBe(true);
    }
    expect(deletePin).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
  });
});
