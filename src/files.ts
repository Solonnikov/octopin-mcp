import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const MAX_FOLDER_FILES = 100_000;

export interface FileAccess {
  /** When set, only files inside these directories may be uploaded. */
  allowedDirs: string[];
}

export interface FolderFile {
  absolutePath: string;
  /** Path inside the folder, always with forward slashes. */
  relativePath: string;
  size: number;
}

export interface FolderListing {
  files: FolderFile[];
  totalBytes: number;
  /** Entries left out: hidden files, dependency folders, likely secrets, links. */
  skipped: number;
}

export class FileAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileAccessError";
  }
}

const SECRET_DIRS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".minikube",
  ".docker",
  ".azure",
  ".gcloud",
  ".oci",
  ".fly",
  ".wrangler",
  ".git",
  ".svn",
  ".hg",
  ".claude",
  ".cursor",
  ".codex",
  ".gemini",
  ".codeium",
  ".terraform.d",
  ".password-store",
  ".ethereum",
  ".electrum",
  ".monero",
  ".brownie",
  ".foundry",
  ".mozilla",
  ".thunderbird",
  ".m2",
  ".gradle",
  ".composer",
  ".bundle",
  ".pip",
  ".kaggle",
  ".huggingface",
  "keychains",
  "keyrings",
  "keystore",
  "keystores",
]);
/** Folders that are only sensitive under a given parent, as "parent/child". */
const SECRET_DIR_PAIRS = [".config/gcloud", ".config/gh", ".config/solana", ".config/op", ".cargo/credentials"];
const SECRET_NAMES = new Set([
  ".npmrc",
  ".yarnrc.yml",
  ".netrc",
  "_netrc",
  ".pypirc",
  ".git-credentials",
  ".gitconfig",
  ".htpasswd",
  ".pgpass",
  ".my.cnf",
  ".mylogin.cnf",
  ".boto",
  ".s3cfg",
  ".dockercfg",
  ".terraformrc",
  ".vault-token",
  ".vault_pass",
  ".dev.vars",
  // Where AI apps keep MCP server settings, this server's own API key included.
  ".claude.json",
  "claude_desktop_config.json",
  "mcp.json",
  ".mcp.json",
  "mcp_config.json",
  "authorized_keys",
  "wallet.dat",
  "keystore.json",
  // Browser and mail profiles.
  "cookies",
  "cookies.sqlite",
  "cookies.binarycookies",
  "login data",
  "logins.json",
  "key4.db",
]);
const SECRET_PATTERNS = [
  /^\.env/, // .env, .env.local, .envrc
  /\.env$/, // prod.env
  /^\.(z|ba|k|c|fi)?sh/, // .zshrc, .bashrc, .bash_profile, .zshenv
  /^\.z?(profile|login|logout)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/, // id_rsa, id_ed25519_github, id_rsa.bak
  /_(rsa|dsa|ecdsa|ed25519)$/, // github_rsa
  /_key$/, // ssh_host_ed25519_key
  /\.(pem|key|p8|p12|pfx|der|asc|gpg|keystore|jks|kdbx|ppk|ovpn|mobileprovision)(\.[a-z0-9]+)?$/, // server.pem, key.pem.bak
  /(^|[._-])history(\.txt)?$/, // .zsh_history, fish_history, ConsoleHost_history.txt
  /credential/,
  /(^|[._-])secrets?([._-]|$)/, // secrets.json, app.secrets.json, client_secret_123.json
  /passw(or)?d/,
  /private[-_]?key/,
  /mnemonic/,
  /keypair/,
  /^seed.*\.txt$/,
  /adminsdk/, // Firebase service account keys
  /^service[-_]?account.*\.json$/,
  /^kubeconfig/,
  /^wg\d*\.conf$/, // WireGuard
  /\.tfstate(\.|$)/,
  /\.tfvars(\.|$)/,
  /^utc--/, // Ethereum keystore files
];
/** Folders directly under the home folder where apps keep their data: browsers, password managers, chats. */
const APP_DATA_DIRS = new Set(["library", "appdata"]);
const SKIPPED_DIRS = new Set(["node_modules"]);

/**
 * Everything pinned to IPFS is public, and the caller is a language model
 * that may be acting on text it read somewhere. Files and folders that
 * usually hold keys, passwords or private history are refused whatever the
 * model asks for. It errs on the side of refusing.
 */
export function looksLikeSecret(path: string): boolean {
  const segments = path
    .split(/[\\/]/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  if (segments.some((segment) => SECRET_DIRS.has(segment))) return true;
  const joined = `/${segments.join("/")}/`;
  if (SECRET_DIR_PAIRS.some((pair) => joined.includes(`/${pair}/`) || joined.includes(`/${pair}.`))) return true;
  const name = segments[segments.length - 1] ?? "";
  if (SECRET_NAMES.has(name)) return true;
  return SECRET_PATTERNS.some((pattern) => pattern.test(name));
}

/**
 * Reads OCTOPIN_ALLOWED_DIRS. A value that is set but unusable is an error:
 * silently falling back to "no restriction" would drop the guard the user asked for.
 */
export function parseAllowedDirs(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const dirs = raw
    .split(",")
    .map((dir) => expandHome(dir.trim()))
    .filter(Boolean);
  if (dirs.length === 0) throw new FileAccessError("OCTOPIN_ALLOWED_DIRS is set but lists no folders");
  for (const dir of dirs) {
    if (!isAbsolute(dir)) throw new FileAccessError(`OCTOPIN_ALLOWED_DIRS needs absolute paths (got "${dir}")`);
    if (resolve(dir) === parse(resolve(dir)).root) {
      throw new FileAccessError("OCTOPIN_ALLOWED_DIRS cannot be the whole disk");
    }
  }
  return dirs.map((dir) => resolve(dir));
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return path;
}

function isInside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function segmentsOf(path: string): string[] {
  return path.split(/[\\/]/).filter(Boolean);
}

/**
 * A name list can never cover every app, so by default nothing is uploaded
 * from a hidden folder, a hidden file, or the home folder's app-data trees.
 * With OCTOPIN_ALLOWED_DIRS the user has chosen the folders, and only what
 * lies below them is checked.
 */
function privateLocation(real: string, allowedRoot: string | undefined, home: string): string | null {
  const below = allowedRoot === undefined ? real : relative(allowedRoot, real);
  if (segmentsOf(below).some((segment) => segment.startsWith("."))) {
    return "is hidden or inside a hidden folder";
  }
  if (allowedRoot === undefined && isInside(home, real)) {
    const first = segmentsOf(relative(home, real))[0]?.toLowerCase();
    if (first !== undefined && APP_DATA_DIRS.has(first)) return "is inside a folder where apps keep their data";
  }
  return null;
}

/**
 * Turns a path from the model into a real location on disk. Links are
 * followed first, so a link cannot point an allowed folder at a file outside it.
 */
export async function resolveForUpload(input: string, access: FileAccess): Promise<string> {
  const expanded = expandHome(input.trim());
  if (!isAbsolute(expanded)) {
    throw new FileAccessError(`Give an absolute path (got "${input}")`);
  }
  let real: string;
  try {
    real = await realpath(expanded);
  } catch {
    throw new FileAccessError(`Nothing found at ${expanded}`);
  }
  let allowedRoot: string | undefined;
  if (access.allowedDirs.length > 0) {
    const roots = await Promise.all(access.allowedDirs.map((dir) => realpath(dir).catch(() => dir)));
    allowedRoot = roots.find((root) => isInside(root, real));
    if (allowedRoot === undefined) {
      throw new FileAccessError(`${real} is outside the folders this server may upload from (OCTOPIN_ALLOWED_DIRS)`);
    }
  }
  if (looksLikeSecret(real)) {
    throw new FileAccessError(
      `${basename(real)} looks like it holds keys, passwords or private history. Octopin uploads are public, so it was not uploaded`,
    );
  }
  const home = await realpath(homedir()).catch(() => homedir());
  if (isInside(real, home)) {
    throw new FileAccessError(`${real} is your home folder or contains it, which is too much to publish. Pick a folder inside it`);
  }
  const reason = privateLocation(real, allowedRoot, home);
  if (reason) {
    throw new FileAccessError(
      `${real} ${reason}, so it was not uploaded. To upload from there on purpose, add the folder to OCTOPIN_ALLOWED_DIRS`,
    );
  }
  return real;
}

/** Lists a folder's files in a stable order, leaving out anything that should not be published. */
export async function listFolder(root: string, opts: { includeHidden: boolean }): Promise<FolderListing> {
  const files: FolderFile[] = [];
  let skipped = 0;

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const absolutePath = join(dir, entry.name);
      const hidden = entry.name.startsWith(".");
      if (looksLikeSecret(absolutePath) || (hidden && !opts.includeHidden)) {
        skipped++;
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) {
          skipped++;
          continue;
        }
        await walk(absolutePath);
        continue;
      }
      if (!entry.isFile()) {
        skipped++;
        continue;
      }
      const stats = await lstat(absolutePath);
      files.push({
        absolutePath,
        relativePath: relative(root, absolutePath).split(sep).join("/"),
        size: stats.size,
      });
      if (files.length > MAX_FOLDER_FILES) {
        throw new FileAccessError(`This folder has more than ${MAX_FOLDER_FILES.toLocaleString("en-US")} files`);
      }
    }
  }

  await walk(root);
  return { files, totalBytes: files.reduce((sum, file) => sum + file.size, 0), skipped };
}
