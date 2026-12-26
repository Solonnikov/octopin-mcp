import { describe, expect, it } from "vitest";
import { describePin, formatBytes } from "./format.js";

describe("formatBytes", () => {
  it.each([
    [0, "0 B"],
    [-5, "0 B"],
    [Number.NaN, "0 B"],
    [512, "512 B"],
    [1024, "1.00 KB"],
    [1536, "1.50 KB"],
    [25 * 1024 * 1024, "25.0 MB"],
    [500 * 1024 * 1024, "500 MB"],
    [3 * 1024 ** 4, "3.00 TB"],
    [5000 * 1024 ** 4, "5000 TB"],
  ])("formats %d as %s", (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected);
  });
});

describe("describePin", () => {
  const pin = {
    id: "pin1",
    cid: "bafyfile",
    filename: "a.png",
    size: 2048,
    isDirectory: false,
    createdAt: "2026-12-26T00:00:00.000Z",
    urls: { ipfs: "ipfs://bafyfile", path: "https://gateway.octopin.app/ipfs/bafyfile" },
  };

  it("lists name, size, CID, both links and the pin id", () => {
    expect(describePin(pin)).toBe(
      [
        "Name: a.png",
        "Size: 2.00 KB",
        "CID: bafyfile",
        "URL: https://gateway.octopin.app/ipfs/bafyfile",
        "IPFS URI: ipfs://bafyfile",
        "Pin id: pin1",
      ].join("\n"),
    );
  });

  it("marks folders", () => {
    expect(describePin({ ...pin, filename: "site", isDirectory: true })).toContain("Name: site (folder)");
  });
});
