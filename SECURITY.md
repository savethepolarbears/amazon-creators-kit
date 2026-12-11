# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately to the maintainers (GitHub Security Advisory on the repository once published) rather than opening a public issue. Include reproduction steps and impact. Maintainers aim to acknowledge within a few business days.

## Threat model (brief)

- **Credentials live only in `.env`** (git-ignored, recommended mode `0600`) and in `~/.cache/amazon-creators-kit/state.sqlite` (directory `0700`, database `0600`). The SQLite store persists LwA access tokens (1-hour bearer tokens) alongside cached catalog payloads — treat both files as secrets and never commit, back up to shared locations, or paste into issues/logs.
- **The MCP server is a local stdio subprocess.** It binds no network ports and makes outbound calls only to Login with Amazon token endpoints and `https://creatorsapi.amazon`. stdout carries protocol frames; secrets are never written to stdout/stderr by design — if you add logging, log to stderr and redact tokens.
- **Multi-tenancy boundary:** anyone who can invoke `amz`/`amz-mcp` or read the state DB can spend your Associates API quota. Run the kit only under accounts you trust; per-host MCP configs should point `AMAZON_ENV_FILE` at a per-user `0600` file.
- **Audit scanning** reads local content files (`--scan`); it never writes to them. The MCP `amazon_audit_asins` tool accepts arbitrary local paths by design — restrict it via your host's permission rules (e.g., Codex `default_tools_approval_mode`, OpenCode permissions, Antigravity `mcp(server/tool)` policies) if untrusted prompts could reach it.
