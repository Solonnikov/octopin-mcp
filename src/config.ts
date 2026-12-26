import { FileAccessError, parseAllowedDirs } from "./files.js";

export const DEFAULT_API_URL = "https://api.octopin.app";
export const DEFAULT_UPLOAD_URL = "https://upload.octopin.app";

export interface Config {
  apiKey: string;
  apiUrl: string;
  uploadUrl: string;
  allowedDirs: string[];
}

export class ConfigError extends Error {}

function baseUrl(raw: string | undefined, fallback: string, name: string): string {
  const value = raw?.trim() || fallback;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a valid URL: ${value}`);
  }
  // The API key rides on every request, so it only goes out over TLS (plain http is for a local backend).
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new ConfigError(`${name} must use https: ${value}`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ConfigError(`${name} must be a plain address, without a login, "?" or "#"`);
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

function allowedDirs(raw: string | undefined): string[] {
  try {
    return parseAllowedDirs(raw);
  } catch (err) {
    if (err instanceof FileAccessError) throw new ConfigError(err.message);
    throw err;
  }
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const apiKey = env.OCTOPIN_API_KEY?.trim();
  if (!apiKey) {
    throw new ConfigError("OCTOPIN_API_KEY is not set. Create an API key at https://octopin.app/app/settings");
  }
  // Checked here with a fixed message, so a key with a stray character can never be echoed back in an error.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new ConfigError("OCTOPIN_API_KEY has a space or an unusual character in it. Copy the key again from Settings");
  }
  const apiUrl = baseUrl(env.OCTOPIN_API_URL, DEFAULT_API_URL, "OCTOPIN_API_URL");
  return {
    apiKey,
    apiUrl,
    // A custom API host (a local backend) serves uploads too unless told otherwise.
    uploadUrl: baseUrl(env.OCTOPIN_UPLOAD_URL, env.OCTOPIN_API_URL?.trim() ? apiUrl : DEFAULT_UPLOAD_URL, "OCTOPIN_UPLOAD_URL"),
    allowedDirs: allowedDirs(env.OCTOPIN_ALLOWED_DIRS),
  };
}
