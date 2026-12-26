import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileAccessError, listFolder, looksLikeSecret, parseAllowedDirs, resolveForUpload } from "./files.js";

let root: string;
let outside: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "octopin-mcp-files-")));
  outside = await realpath(await mkdtemp(join(tmpdir(), "octopin-mcp-outside-")));
  await mkdir(join(root, "site/css"), { recursive: true });
  await mkdir(join(root, "site/node_modules/pkg"), { recursive: true });
  await mkdir(join(root, "site/.git"), { recursive: true });
  await mkdir(join(root, "site/.well-known"), { recursive: true });
  await mkdir(join(root, "empty"));
  await writeFile(join(root, "site/index.html"), "<h1>hi</h1>");
  await writeFile(join(root, "site/css/style.css"), "body{}");
  await writeFile(join(root, "site/b.txt"), "b");
  await writeFile(join(root, "site/a.txt"), "aa");
  await writeFile(join(root, "site/.env"), "SECRET=1");
  await writeFile(join(root, "site/.env.production"), "SECRET=2");
  await writeFile(join(root, "site/server.pem"), "key");
  await writeFile(join(root, "site/.hidden"), "h");
  await writeFile(join(root, "site/.well-known/security.txt"), "contact");
  await writeFile(join(root, "site/.git/config"), "[core]");
  await writeFile(join(root, "site/node_modules/pkg/index.js"), "x");
  await writeFile(join(outside, "private.txt"), "private");
  await symlink(join(outside, "private.txt"), join(root, "site/link.txt"));
  await symlink(join(outside, "private.txt"), join(root, "escape.txt"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("looksLikeSecret", () => {
  it.each([
    "/home/me/.env",
    "/home/me/app/.env.local",
    "/home/me/.ssh/known_hosts",
    "/home/me/.AWS/config",
    "/home/me/id_ed25519",
    "/home/me/certs/Server.PEM",
    "/home/me/app/private.key",
    "/home/me/.npmrc",
    "C:\\Users\\me\\.ssh\\id_rsa",
    "/home/me/wallet.dat",
    "/home/me/repo/.git",
    "/home/me/repo/.git/config",
    "/home/me/.ssh",
    "/home/me/.config/gcloud/application_default_credentials.json",
    "/home/me/.config/gh/hosts.yml",
    "/home/me/.config/solana/id.json",
    "/home/me/.claude/.credentials.json",
    "/home/me/.terraform.d/credentials.tfrc.json",
    "/home/me/.cargo/credentials.toml",
    "/home/me/.vault-token",
    "/home/me/keys/service-account.json",
    "/home/me/keys/service_account-prod.json",
    "/home/me/.zsh_history",
    "/home/me/.bash_history",
    "/home/me/.pgpass",
    "/home/me/.my.cnf",
    "/home/me/app/.envrc",
    "/home/me/app/prod.env",
    "/home/me/app/.dev.vars",
    "/home/me/infra/terraform.tfstate",
    "/home/me/infra/terraform.tfstate.backup",
    "/home/me/infra/prod.tfvars",
    "/home/me/app/secrets.json",
    "/home/me/app/secret.yaml",
    "/home/me/id_rsa.bak",
    "/home/me/id_ed25519_github",
    "/home/me/github_rsa",
    "/home/me/vpn/office.ovpn",
    "/home/me/putty.ppk",
    "/home/me/key.pem.bak",
    "/Users/me/Library/Keychains/login.keychain-db",
    "/home/me/.ethereum/keystore/UTC--2026-01-01T00-00-00Z--abc",
    "/home/me/backup/UTC--2026-01-01T00-00-00Z--abc",
    "/home/me/aws-credentials.csv",
    "/home/me/.claude.json",
    "/Users/me/Library/Application Support/Claude/claude_desktop_config.json",
    "/home/me/proj/.cursor/mcp.json",
    "/home/me/proj/.mcp.json",
    "/home/me/proj/.vscode/mcp.json",
    "/home/me/.codex/auth.json",
    "/home/me/.gemini/settings.json",
    "/home/me/.codeium/windsurf/mcp_config.json",
    "/home/me/.zshrc",
    "/home/me/.bashrc",
    "/home/me/.bash_profile",
    "/home/me/.profile",
    "/home/me/.zshenv",
    "/home/me/.zprofile",
    "/home/me/.local/share/fish/fish_history",
    "/home/me/ConsoleHost_history.txt",
    "/home/me/chrome/Default/Cookies",
    "/home/me/chrome/Default/Login Data",
    "/home/me/.mozilla/firefox/x.default/logins.json",
    "/home/me/ff/key4.db",
    "/home/me/ff/cookies.sqlite",
    "/home/me/.yarnrc.yml",
    "/home/me/.gitconfig",
    "/home/me/.dockercfg",
    "/home/me/.m2/settings.xml",
    "/home/me/keys/client_secret_123.apps.json",
    "/home/me/keys/app.secrets.json",
    "/home/me/keys/my-secrets.yaml",
    "/home/me/keys/proj-firebase-adminsdk-abc.json",
    "/home/me/keys/AuthKey_ABC.p8",
    "/home/me/keys/backup.gpg",
    "/home/me/keys/ssh_host_ed25519_key",
    "/home/me/.ssh2/authorized_keys",
    "/home/me/passwords.txt",
    "/home/me/Passwd-list.csv",
    "/home/me/private_key.txt",
    "/home/me/privatekey.hex",
    "/home/me/mnemonic.txt",
    "/home/me/seed phrase.txt",
    "/home/me/my-keypair.json",
    "/home/me/kubeconfig.yaml",
    "/home/me/wg0.conf",
    "/home/me/.foundry/keystores/main",
    "/home/me/.electrum/wallets/default_wallet",
    "/home/me/.local/share/keyrings/login.keyring",
  ])("flags %s", (path) => {
    expect(looksLikeSecret(path)).toBe(true);
  });

  it.each([
    "/home/me/photo.png",
    "/home/me/environment.md",
    "/home/me/keys.txt",
    "/home/me/site/index.html",
    "/home/me/monkey.json",
    "/home/me/secretary.txt",
    "/home/me/history.md",
    "/home/me/site/.well-known/security.txt",
    "/home/me/gitignore-guide.md",
    "/home/me/config/app.json",
    "/home/me/keyboard.png",
    "/home/me/site/design-tokens.json",
    "/home/me/site/tokens.css",
    "/home/me/docs/password-reset-flow.png".replace("password", "pass"),
    "/home/me/seedling.png",
    "/home/me/art/monkey_keys.png",
    "/home/me/nft/1.json",
    "/home/me/site/shell.html",
    "/home/me/profile.png",
    "",
  ])("lets %s through", (path) => {
    expect(looksLikeSecret(path)).toBe(false);
  });
});

describe("parseAllowedDirs", () => {
  it("returns nothing when unset", () => {
    expect(parseAllowedDirs(undefined)).toEqual([]);
  });

  it.each(["", "  ", ",", " , ,"])("refuses a value that is set but lists nothing (%j)", (raw) => {
    expect(() => parseAllowedDirs(raw)).toThrow(/lists no folders/);
  });

  it.each(["projects", "./here", "~someone/x", "/tmp/ok,relative/dir"])("refuses a relative folder (%j)", (raw) => {
    expect(() => parseAllowedDirs(raw)).toThrow(/absolute paths/);
  });

  it("refuses the whole disk", () => {
    expect(() => parseAllowedDirs("/")).toThrow(/whole disk/);
    expect(() => parseAllowedDirs("/tmp/a,/")).toThrow(/whole disk/);
  });

  it("drops empty entries between real ones", () => {
    expect(parseAllowedDirs("/tmp/a,, /tmp/b/ ,")).toEqual([resolve("/tmp/a"), resolve("/tmp/b")]);
  });

  it("expands the home folder", () => {
    expect(parseAllowedDirs("~, ~/work")).toEqual([homedir(), join(homedir(), "work")]);
  });
});

describe("resolveForUpload", () => {
  const open = { allowedDirs: [] };

  it("returns the real path of an existing file", async () => {
    expect(await resolveForUpload(`  ${join(root, "site/index.html")} `, open)).toBe(join(root, "site/index.html"));
  });

  it("refuses a relative path", async () => {
    await expect(resolveForUpload("site/index.html", open)).rejects.toThrow(/absolute path/);
  });

  it("refuses a path that does not exist", async () => {
    await expect(resolveForUpload(join(root, "nope.txt"), open)).rejects.toThrow(/Nothing found/);
  });

  it("refuses files that look like secrets", async () => {
    await expect(resolveForUpload(join(root, "site/.env"), open)).rejects.toThrow(FileAccessError);
    await expect(resolveForUpload(join(root, "site/server.pem"), open)).rejects.toThrow(/keys, passwords or private history/);
  });

  it("refuses a .git folder, a file inside one, and a link to one", async () => {
    await expect(resolveForUpload(join(root, "site/.git"), open)).rejects.toThrow(FileAccessError);
    await expect(resolveForUpload(join(root, "site/.git/config"), open)).rejects.toThrow(FileAccessError);
    await symlink(join(root, "site/.git"), join(root, "history-link"));
    await expect(resolveForUpload(join(root, "history-link"), open)).rejects.toThrow(FileAccessError);
  });

  it("refuses a hidden file and anything inside a hidden folder by default", async () => {
    await expect(resolveForUpload(join(root, "site/.hidden"), open)).rejects.toThrow(/hidden or inside a hidden folder/);
    await expect(resolveForUpload(join(root, "site/.well-known/security.txt"), open)).rejects.toThrow(
      /OCTOPIN_ALLOWED_DIRS/,
    );
    await expect(resolveForUpload(join(root, "site/.well-known"), open)).rejects.toThrow(FileAccessError);
  });

  it("allows a hidden folder the user listed, but still nothing hidden below it", async () => {
    const access = { allowedDirs: [join(root, "site/.well-known")] };
    expect(await resolveForUpload(join(root, "site/.well-known/security.txt"), access)).toBe(
      join(root, "site/.well-known/security.txt"),
    );
    await expect(resolveForUpload(join(root, "site/.hidden"), { allowedDirs: [join(root, "site")] })).rejects.toThrow(
      /hidden/,
    );
  });

  it("refuses the home folder, its parents, and its app-data folders", async () => {
    const home = await realpath(homedir());
    await expect(resolveForUpload("~", open)).rejects.toThrow(/home folder/);
    await expect(resolveForUpload(join(home, ".."), open)).rejects.toThrow(/home folder/);
    await expect(resolveForUpload("/", open)).rejects.toThrow(/home folder/);
    await expect(resolveForUpload("~", { allowedDirs: [home] })).rejects.toThrow(/home folder/);
    for (const name of ["Library", "AppData"]) {
      const dir = join(home, name);
      const exists = await realpath(dir).then(
        () => true,
        () => false,
      );
      if (exists) await expect(resolveForUpload(dir, open)).rejects.toThrow(/apps keep their data/);
    }
  });

  it("allows paths inside an allowed folder, including the folder itself", async () => {
    const access = { allowedDirs: [join(root, "site")] };
    expect(await resolveForUpload(join(root, "site/css/style.css"), access)).toBe(join(root, "site/css/style.css"));
    expect(await resolveForUpload(join(root, "site"), access)).toBe(join(root, "site"));
  });

  it("refuses paths outside the allowed folders", async () => {
    const access = { allowedDirs: [join(root, "site")] };
    await expect(resolveForUpload(join(outside, "private.txt"), access)).rejects.toThrow(/OCTOPIN_ALLOWED_DIRS/);
    await expect(resolveForUpload(join(root, "site-other"), access)).rejects.toThrow();
  });

  it("refuses a link that leads out of the allowed folders", async () => {
    await expect(resolveForUpload(join(root, "escape.txt"), { allowedDirs: [root] })).rejects.toThrow(
      /OCTOPIN_ALLOWED_DIRS/,
    );
  });

  it("still works when an allowed folder does not exist", async () => {
    const access = { allowedDirs: [join(root, "missing"), root] };
    expect(await resolveForUpload(join(root, "site/a.txt"), access)).toBe(join(root, "site/a.txt"));
  });
});

describe("listFolder", () => {
  it("lists files in a stable order and leaves out hidden files, dependencies, secrets and links", async () => {
    const listing = await listFolder(join(root, "site"), { includeHidden: false });
    expect(listing.files.map((f) => f.relativePath)).toEqual(["a.txt", "b.txt", "css/style.css", "index.html"]);
    expect(listing.files.map((f) => f.size)).toEqual([2, 1, 6, 11]);
    expect(listing.totalBytes).toBe(20);
    // .env, .env.production, .git, .hidden, .well-known, link.txt, node_modules, server.pem
    expect(listing.skipped).toBe(8);
  });

  it("includes hidden files on request, but never .git or secrets", async () => {
    const listing = await listFolder(join(root, "site"), { includeHidden: true });
    expect(listing.files.map((f) => f.relativePath)).toEqual([
      ".hidden",
      ".well-known/security.txt",
      "a.txt",
      "b.txt",
      "css/style.css",
      "index.html",
    ]);
    expect(listing.skipped).toBe(6);
  });

  it("returns nothing for an empty folder", async () => {
    expect(await listFolder(join(root, "empty"), { includeHidden: false })).toEqual({
      files: [],
      totalBytes: 0,
      skipped: 0,
    });
  });
});
