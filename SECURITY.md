# Security Policy

## Reporting a Vulnerability

Please report suspected vulnerabilities privately using [GitHub Security Advisories](https://github.com/savethepolarbears/amazon-creators-kit/security/advisories/new) rather than opening a public issue. Include reproduction steps and impact. Maintainers aim to acknowledge within a few business days.

## Threat Model & Safeguards

- **Secret & token storage (`0600` including WAL sidecars):** Credentials live only in `.env` (git-ignored, recommended mode `0600`). The shared SQLite state database (`~/.cache/amazon-creators-kit/state.sqlite`, parent directory `0700`) caches 1-hour Login with Amazon (LwA) bearer tokens alongside 23-hour catalog payloads. `CreatorsSqliteStore` enforces mode `0600` on `state.sqlite`, `state.sqlite-wal`, and `state.sqlite-shm` **after** `PRAGMA journal_mode = WAL` initialization and after every token write. Treat both `.env` and `state.sqlite*` as secrets and never commit or store them in shared directories.
- **Local stdio MCP subprocess:** `amz-mcp` binds no network ports and makes outbound HTTPS calls only to official LwA OAuth token endpoints (`api.amazon.com`, `api.amazon.co.uk`, `api.amazon.co.jp`) and `https://creatorsapi.amazon/catalog/v1/*`. `stdout` carries JSON-RPC protocol frames exclusively; secrets are never logged to `stdout` or `stderr`.
- **Workspace jail & DoS guards on `amazon_audit_asins`:** Because `amazon_audit_asins` carries `readOnlyHint: true`, MCP mode restricts `scanPaths` and `asinFiles` to `AMAZON_AUDIT_ROOT` (defaulting to `process.cwd()`), rejects any path traversal outside that root, skips symbolic links (`lstat` + `isSymbolicLink()` — preventing symlink escapes and infinite symlink loops), skips files larger than `5 MiB`, caps traversal at `10,000` files, and omits clean `HEALTHY` entries by default to protect agent context windows.
- **Multi-tenancy boundary:** Anyone who can invoke `amz` / `amz-mcp` or read the state DB can spend your Associates API quota. Run the kit only under trusted OS accounts and point `AMAZON_ENV_FILE` at a per-user `0600` `.env` file.
