import type { PinInfo } from "./client.js";

const UNITS = ["B", "KB", "MB", "GB", "TB"];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), UNITS.length - 1);
  const value = bytes / 1024 ** exponent;
  const digits = exponent === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${UNITS[exponent]}`;
}

export function describePin(pin: PinInfo): string {
  return [
    `Name: ${pin.filename}${pin.isDirectory ? " (folder)" : ""}`,
    `Size: ${formatBytes(pin.size)}`,
    `CID: ${pin.cid}`,
    `URL: ${pin.urls.path}`,
    `IPFS URI: ${pin.urls.ipfs}`,
    `Pin id: ${pin.id}`,
  ].join("\n");
}
