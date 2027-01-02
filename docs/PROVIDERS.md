# Registering `amz-mcp` with each agent host

All four hosts speak MCP over stdio: they spawn `node dist/mcp.js` as a subprocess and exchange JSON-RPC on stdin/stdout. Two rules apply everywhere:

1. **stdout is the protocol channel.** The server never logs to stdout; pass `--disable-warning=ExperimentalWarning` (or set `NODE_OPTIONS=--disable-warning=ExperimentalWarning` when invoking global `amz`/`amz-mcp` shims on Node 22) so `node:sqlite` banners stay off stderr noise. Node 24+ runs cleanly without warnings.
2. **Secrets stay in `.env`, not in host config.** Point `AMAZON_ENV_FILE` at a `0600` `.env` (in this repo after `cp .env.example .env`, or anywhere else). Host configs below reference that path and contain no credentials. Optionally set `AMAZON_AUDIT_ROOT` to restrict which directory `amazon_audit_asins` may scan (defaults to `process.cwd()`).

Replace `/ABSOLUTE/PATH/TO/amazon-creators-kit` with your clone's absolute path everywhere.

---

## Claude Code

Docs: <https://code.claude.com/docs/en/mcp-quickstart> — `claude mcp add`, scopes `local` (default, `~/.claude.json` per-project entry), `project` (`.mcp.json` in repo root), `user` (all projects).

```bash
claude mcp add -s user amazon-creators \
  -e AMAZON_ENV_FILE=/ABSOLUTE/PATH/TO/amazon-creators-kit/.env \
  -- node --disable-warning=ExperimentalWarning /ABSOLUTE/PATH/TO/amazon-creators-kit/dist/mcp.js

claude mcp get amazon-creators   # expect: Connected
```

Project-scoped alternative (`.mcp.json` in your project root; teammates get prompted to approve it):

```json
{
  "mcpServers": {
    "amazon-creators": {
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "/ABSOLUTE/PATH/TO/amazon-creators-kit/dist/mcp.js"],
      "env": { "AMAZON_ENV_FILE": "/ABSOLUTE/PATH/TO/amazon-creators-kit/.env" }
    }
  }
}
```

Verify in-session with `/mcp`. Remove with `claude mcp remove amazon-creators`.

## Codex CLI / ChatGPT desktop app

Docs: <https://developers.openai.com/codex/mcp/> — Codex stores MCP servers in `~/.codex/config.toml` (shared by CLI, desktop app, and IDE extension), or per-project `.codex/config.toml` for trusted projects. STDIO servers use `[mcp_servers.<name>]` with `command`, `args`, `env`, and `env_vars` (forward from Codex's own environment — preferred for secrets).

```toml
[mcp_servers.amazon-creators]
command = "node"
args = ["--disable-warning=ExperimentalWarning", "/ABSOLUTE/PATH/TO/amazon-creators-kit/dist/mcp.js"]
env_vars = ["AMAZON_ENV_FILE"]
```

```bash
export AMAZON_ENV_FILE=/ABSOLUTE/PATH/TO/amazon-creators-kit/.env
codex mcp list            # or type /mcp in a Codex session
```

Notes: `startup_timeout_sec` default is 10s — a cold `node dist/mcp.js` start is well under that. Keep tool instructions short: Codex reads the server `instructions` field for cross-tool guidance (first 512 chars matter). In the desktop app the same entries appear under Settings → MCP servers.

## OpenCode

Docs: <https://opencode.ai/docs/mcp-servers/> — servers live under `mcp.servers` in `opencode.json`/`opencode.jsonc` (V2 schema; project config or `--global` for user config). Local servers: `type: "local"`, `command` is an array, env goes in `environment`, and `disabled` (not `enabled`) keeps a server dormant. Use `{env:NAME}` substitution for values inherited from the shell.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "amazon-creators": {
        "type": "local",
        "command": ["node", "--disable-warning=ExperimentalWarning", "/ABSOLUTE/PATH/TO/amazon-creators-kit/dist/mcp.js"],
        "environment": {
          "AMAZON_ENV_FILE": "/ABSOLUTE/PATH/TO/amazon-creators-kit/.env"
        }
      }
    }
  }
}
```

Or via CLI (writes the project config; add `--global` for user config):

```bash
opencode mcp add amazon-creators --global \
  --env AMAZON_ENV_FILE=/ABSOLUTE/PATH/TO/amazon-creators-kit/.env \
  -- node --disable-warning=ExperimentalWarning /ABSOLUTE/PATH/TO/amazon-creators-kit/dist/mcp.js

opencode mcp list    # expect: ✓ amazon-creators connected
```

Notes: OpenCode probes for the `2026-07-28` protocol revision by default (`protocol: "auto"`) and falls back to the classic `initialize` handshake — this server works either way. Tools are namespaced `amazon_creators_<tool>` (Code Mode default). A local server runs once per directory unless `"pool": true` is set.

## Google Antigravity (App / CLI / IDE)

Docs: <https://antigravity.google/docs/mcp> — config is `mcp_config.json` with a top-level `mcpServers` map: global at `~/.gemini/config/mcp_config.json`, workspace at `.agents/mcp_config.json`. Local stdio servers use `command` + `args` + `env`.

```json
{
  "mcpServers": {
    "amazon-creators": {
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "/ABSOLUTE/PATH/TO/amazon-creators-kit/dist/mcp.js"],
      "env": {
        "AMAZON_ENV_FILE": "/ABSOLUTE/PATH/TO/amazon-creators-kit/.env"
      }
    }
  }
}
```

Manage from the Antigravity App (Customizations → Installed → MCP Servers), the IDE, or `agy mcp` in the CLI; `/mcp` inside a CLI session authenticates/lists servers.

Notes: Antigravity lazy-loads tool schemas by default (writes them under `~/.gemini/antigravity/mcp/amazon-creators/` and invokes via `call_mcp_tool`); set `"tools": { "amazon_search_items": { "eager": true } }` on frequently used tools to register them upfront. Default timeouts (300s connect / 180s per call) are ample; override with `timeoutSeconds` if a batch audit runs long.

## Claude Desktop (bonus)

Config: `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows).

```json
{
  "mcpServers": {
    "amazon-creators": {
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "/ABSOLUTE/PATH/TO/amazon-creators-kit/dist/mcp.js"],
      "env": { "AMAZON_ENV_FILE": "/ABSOLUTE/PATH/TO/amazon-creators-kit/.env" }
    }
  }
}
```

Restart Claude Desktop after editing.

---

## Verifying any host without a chat client

The server speaks plain JSON-RPC over stdio, so this works regardless of host:

```bash
printf '%s\n%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke","version":"0.0.1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | AMAZON_ENV_FILE=$PWD/.env node dist/mcp.js
```

Expect an `initialize` result (`serverInfo.name: "amazon-creators-kit"`) followed by the six `amazon_*` tools. Or use the official inspector:

```bash
npx @modelcontextprotocol/inspector --cli \
  node --disable-warning=ExperimentalWarning dist/mcp.js --method tools/list
```
