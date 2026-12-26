# octopin-mcp

[![octopin-mcp MCP server](https://glama.ai/mcp/servers/Solonnikov/octopin-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Solonnikov/octopin-mcp)

An MCP server for [Octopin](https://octopin.app), the IPFS pinning service. It lets Claude, Cursor, VS Code, Windsurf and other AI assistants upload files and folders from your computer to IPFS, keep them pinned, and hand you back the CID and a public link.

Ask your assistant things like:

- "Upload `~/Desktop/logo.png` to IPFS and give me the link."
- "Deploy the `dist` folder to IPFS."
- "Write the metadata JSON for this NFT and pin it."
- "What do I have pinned, and how much storage is left?"

## Setup

1. Create a free account at [octopin.app](https://octopin.app) and an API key in [Settings](https://octopin.app/app/settings). Keys start with `opk_`.
2. Add the server to your assistant. It needs Node.js 20 or newer.

### Claude Code

```bash
claude mcp add octopin --env OCTOPIN_API_KEY=opk_your_key -- npx -y octopin-mcp
```

### Claude Desktop

Add this to `claude_desktop_config.json` (Settings, Developer, Edit Config), then restart Claude:

```json
{
  "mcpServers": {
    "octopin": {
      "command": "npx",
      "args": ["-y", "octopin-mcp"],
      "env": { "OCTOPIN_API_KEY": "opk_your_key" }
    }
  }
}
```

### Cursor

Add the same block to `~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project).

### Other assistants

MCP is an open standard, so this is not tied to Claude or Cursor. Any app that can start a local MCP server works, including VS Code, Windsurf, Cline, Zed, Codex CLI and Gemini CLI. Most of them take the same `mcpServers` block as above in their own MCP settings file. In all of them the command is `npx -y octopin-mcp` and the key goes in the `OCTOPIN_API_KEY` environment variable.

## Tools

| Tool | What it does |
| --- | --- |
| `upload_file` | Upload one file from disk. Returns its CID and gateway URL. |
| `upload_folder` | Upload a folder as one IPFS directory with a single root CID. Good for static sites and NFT collections. |
| `upload_content` | Upload text, JSON or base64 data from the conversation as a file, up to 5 MB. |
| `pin_cid` | Pin content that is already on IPFS by its CID. Needs a paid plan. |
| `get_pin_status` | Check a `pin_cid` request: queued, pinning, pinned or failed. |
| `list_pins` | List your pins, newest first, optionally filtered by name or CID. |
| `delete_pin` | Delete a pin by its pin id. |
| `get_account` | Show your plan, storage used and file limits. |

## Plans and limits

The server uses your Octopin account, so your plan's limits apply: uploads count toward your storage and file count, and each file has to fit your plan's per-file limit. The free plan works. Limits are checked before any bytes are sent, so when an upload would go over one, nothing is stored and the assistant is told why, with a link to [pricing](https://octopin.app/pricing).

Files are streamed from disk, so a multi-gigabyte upload does not load into memory.

## Safety

Everything pinned to IPFS is public: anyone with the CID or link can open it, and it cannot be taken back once someone has fetched it. An assistant can also be misled by text it reads, so the server has guards that do not depend on the model:

- Nothing is uploaded from a hidden file or folder (a name starting with a dot), from your home folder as a whole, or from the folders where apps keep their data (`Library` on macOS, `AppData` on Windows). That covers browser profiles, password managers, chat apps, shell startup files and the config files where AI apps store API keys, this server's own key included.
- Files and folders that usually hold keys, passwords or private history are never uploaded, wherever they are: `.env` files, SSH keys, `.pem` and `.key` files, `.npmrc`, shell history, Terraform state, wallet keystores, MCP config files, anything with "credential", "secret" or "password" in its name, and anything inside `.git`, `.ssh`, `.aws`, `.gnupg`, `.kube` or similar folders.
- Folder uploads leave out hidden files, `node_modules` and links. Pass `include_hidden` to keep dotfiles such as `.well-known`.
- Links are resolved before any check, so a link cannot smuggle in a file from elsewhere.
- Set `OCTOPIN_ALLOWED_DIRS` to limit uploads to the folders you choose. This is the strongest guard, and worth setting. A folder you list is allowed even if it is hidden.
- Limits are checked before upload, and `delete_pin` is marked as destructive, so clients that ask for confirmation will ask.

What these guards cannot do:

- They cannot know that a file called `notes.txt` or `backup.sql` holds a password.
- `upload_content` publishes whatever text the assistant passes to it. If your assistant can read a private file with another tool, nothing here stops it from pasting the contents in.

So keep your assistant's confirmation prompts on for uploads, and use `OCTOPIN_ALLOWED_DIRS`.

Your API key is only sent to Octopin, over HTTPS.

## Configuration

| Variable | Required | What it does |
| --- | --- | --- |
| `OCTOPIN_API_KEY` | yes | Your Octopin API key. |
| `OCTOPIN_ALLOWED_DIRS` | no | Comma-separated absolute folders the server may upload from, for example `~/projects,~/Desktop`. Without it, any path is allowed except hidden, app-data and secret-looking ones. |
| `OCTOPIN_API_URL` | no | API host. Defaults to `https://api.octopin.app`. |
| `OCTOPIN_UPLOAD_URL` | no | Upload host. Defaults to `https://upload.octopin.app`. |

## Development

```bash
npm install
npm test
npm run build
```

`npm run e2e` runs every tool through a real MCP client against the backend named by `OCTOPIN_API_URL`, and deletes what it uploaded.

## License

MIT
