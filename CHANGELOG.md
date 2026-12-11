# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-11

### Added

- Unified TypeScript core for the Amazon Creators API (`src/core/`): regional LwA v3.x OAuth (NA 3.1 / EU 3.2 / FE 3.3) with SQLite-cached tokens, cross-process rate limiting, 23-hour Associates-compliant response cache, auto-batched `GetItems` (10 ASINs/call), `offersV2` normalization, and dead/OOS ASIN auditing.
- `amz` CLI (`src/cli.ts`): `sites`, `search`, `items`, `variations`, `nodes`, `audit` (exit code 2 on findings), and `mcp` subcommands, built on Node's `util.parseArgs`.
- `amz-mcp` stdio MCP server (`src/mcp-server.ts`, MCP TypeScript SDK v2): `amazon_list_sites`, `amazon_search_items`, `amazon_get_items`, `amazon_get_variations`, `amazon_get_browse_nodes`, `amazon_audit_asins`.
- Multi-site routing via `AMAZON_SITES_JSON` with optional per-site `credentialRegion` override (per official Amazon docs, credentials are global; the region only selects the token endpoint).
- Host registration docs for Claude Code, Codex, OpenCode, Antigravity, and Claude Desktop (`docs/PROVIDERS.md`, `examples/`).
- `node:test` suite with mocked fetch (routing, chunking, cache hits, error surfacing, ISBN string safety, audit extraction).
- Corrections vs. the original blueprint (see `docs/REPORT-ANALYSIS.md`): `serveStdio` returns void; IE marketplace added to EU; `GetBrowseNodes` implemented; empty-string credential fallback fixed.
