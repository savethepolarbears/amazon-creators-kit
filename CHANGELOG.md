# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.1] - 2026-12-11

### Fixed

- **Live `GetVariations` contract fix (`src/core/creators-client.ts`)**: Removed invalid `"variationAttributes"` from `DEFAULT_VARIATION_RESOURCES` (Amazon returns `variationAttributes` on variation items by default and rejects it as an HTTP 400 enum error if passed in `resources`), and parsed live `variationsResult.variationSummary.variationDimensions` object arrays (`{ name, displayName, values }`) into `variationDimensions` and `variationDimensionDetails`.

### Added

- **Associates Central UI credential env aliases (`src/core/config.ts`, `.env.example`, `README.md`)**: Added `AMAZON_<REGION>_CREDENTIAL_ID` / `AMAZON_<REGION>_CREDENTIAL_SECRET` aliases matching Amazon's Associates Central UI labels (**Credential ID** and **Credential Secret**) while preserving full backward compatibility with `AMAZON_LWA_<REGION>_CLIENT_ID/SECRET` and `AMAZON_CREDENTIAL_ID/SECRET`, and explicitly documented that **Application** / **Application ID** are UI metadata only and not used by the API.

## [1.1.0] - 2026-12-11

### Fixed

- **P0 — `GetBrowseNodes` live API contract (`src/core/creators-client.ts`)**: Replaced invalid item-level `browseNodeInfo.*` resource names with official `browseNodes.ancestor` and `browseNodes.children`, unwound Amazon's recursive nested `ancestor` object (with cycle protection), surfaced `children` and `salesRank`, validated positive numeric IDs (`/^\d+$/`), and added automatic 10-ID batch chunking with per-node 23h caching.
- **P0 — `.txt` directory scanning false positives (`src/core/auditor.ts`)**: Stopped splitting prose words inside `.txt` files (`robots.txt`, `llms.txt`, etc.) during recursive `--scan` runs. Added dedicated `--asin-file` / `asinFiles` support with strict pre-uppercase ASIN/ISBN-10 validation and `#` comment stripping.
- **P1 — Credential-scoped rate-limit bucket (`src/core/creators-client.ts`)**: Removed `partnerTag` from SQLite rate-limit `bucketKey`, keying on `(sha256(clientId), marketplace)` so multi-tag sites sharing one Associates account stay within their real TPS ceiling.
- **P1 — Condition-isolated item cache (`src/core/creators-client.ts`)**: Included `condition` in `itemCacheKey` and prevented `searchItems` filtered by non-`Any` condition from poisoning canonical `getItems` / `audit` cache entries.
- **P1 — Not-found & transient failure resilience (`src/core/creators-client.ts`)**: Handled HTTP 404 `ResourceNotFoundException` and `NoResults` across `searchItems`, `getVariations`, `getItems`, and `getBrowseNodes`; added `Retry-After` / `retryAfterSeconds` parsing on HTTP 429 and bounded jittered retries for HTTP 500–504 and network/timeout errors.
- **P1 — SQLite WAL permissions, token PK & read purity (`src/core/sqlite-store.ts`)**: Hardened `0600` permissions on `state.sqlite`, `-wal`, and `-shm` after `PRAGMA journal_mode = WAL` and after every token write; migrated `oauth_tokens` to composite `PRIMARY KEY (region, client_id_hash)`; cached all prepared statements; moved expired cache purge to startup so `getCached()` is a pure read; added WAL checkpointing on `close()`.
- **P1 — MCP `amazon_audit_asins` security & context bounds (`src/core/auditor.ts`, `src/mcp-server.ts`)**: Added `AMAZON_AUDIT_ROOT` (defaulting to `cwd`) workspace path jail, symlink skipping (eliminating symlink escapes and loops), 5 MiB per-file size cap, 10,000-file limit, and `includeHealthy: false` + `maxOccurrencesPerAsin: 20` defaults on MCP audit output.
- **P1 — Config partial overrides & marketplace normalization (`src/core/config.ts`)**: Merged single `--partner-tag` or `--marketplace` overrides onto `--site` instead of silently ignoring them, and normalized bare/uppercase domains (`amazon.de`, `WWW.AMAZON.COM`).

### Added

- **Shared Zod v4 validation (`src/core/schemas.ts`)**: Shared strict input validation across both `cli.ts` and `mcp-server.ts`, rejecting `NaN` CLI integers, invalid enums, and `minPrice > maxPrice`, while exposing `--region` / `region` on both surfaces.
- **Monetization audit warnings (`src/core/auditor.ts`)**: Captures URL marketplace and `?tag=` query parameters to flag `WRONG_MARKETPLACE`, `MISSING_TAG`, `TAG_MISMATCH`, and `NON_BUY_BOX_ONLY`, and extracts camelCase JSX/Gutenberg props like `productAsin="B0..."`.
- **`dealDetails` support (`src/core/creators-client.ts`)**: Surfaces `offersV2.listings[].dealDetails` (`badge`, `accessType`, `percentClaimed`, `startTime`, `endTime`, `earlyAccessDurationInMilliseconds`) on normalized items.
- **Operational CLI subcommands (`src/cli.ts`)**: Added `amz doctor` (live LwA OAuth + 1-item catalog eligibility probe), `amz cache:purge [--expired-only]` (purges `api_cache` while preserving OAuth tokens and rate-limit state), and `--version` / `-v`.
- **MCP SDK v2 lifecycle & metadata (`src/mcp-server.ts`)**: Added concise server `instructions`, complete tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), `serveStdio` `StdioServerHandle` graceful teardown, and `beforeExit`/`exit` WAL checkpointing on `stdin` EOF.
- **Regression test suite (`tests/regressions.test.ts`)**: End-to-end mocked and child-process tests covering all P0, P1, and P2 fixes.

## [1.0.0] - 2026-12-11

### Added

- Unified TypeScript core for the Amazon Creators API (`src/core/`): regional LwA v3.x OAuth (NA 3.1 / EU 3.2 / FE 3.3) with SQLite-cached tokens, cross-process rate limiting, 23-hour Associates-compliant response cache, auto-batched `GetItems` (10 ASINs/call), `offersV2` normalization, and dead/OOS ASIN auditing.
- `amz` CLI (`src/cli.ts`): `sites`, `search`, `items`, `variations`, `nodes`, `audit` (exit code 2 on findings), and `mcp` subcommands, built on Node's `util.parseArgs`.
- `amz-mcp` stdio MCP server (`src/mcp-server.ts`, MCP TypeScript SDK v2): `amazon_list_sites`, `amazon_search_items`, `amazon_get_items`, `amazon_get_variations`, `amazon_get_browse_nodes`, `amazon_audit_asins`.
- Multi-site routing via `AMAZON_SITES_JSON` with optional per-site `credentialRegion` override.
- Host registration docs for Claude Code, Codex, OpenCode, Antigravity, and Claude Desktop (`docs/PROVIDERS.md`, `examples/`).
