# Report analysis: blueprint vs. verified facts

This package implements the "unified TypeScript core + CLI + thin MCP wrapper" blueprint from the commissioning report, with corrections where official documentation or the installed SDK contradicts it. Research was done with Context7 (Amazon Creators API official docs, MCP TypeScript SDK, Node.js v22 API), DeepWiki (MCP TypeScript SDK), npm registry metadata/README for `@houtini/amazon-creators-mcp`, and primary host documentation for Claude Code, Codex, OpenCode, and Antigravity. (Notes on research-tool failures are at the end.)

## Claims verified as correct

| Blueprint claim | Verification |
|---|---|
| `@houtini/amazon-creators-mcp` is MIT, local-only, single-site (`AMAZON_PARTNER_TAG`/`AMAZON_MARKETPLACE`/`AMAZON_CREDENTIAL_VERSION` env, one process per site) | npm registry README v0.4.3: exactly those five env vars, gains from "chatting inside Claude Desktop", no CLI bin besides the MCP server (`bin: dist/index.js` only). |
| Houtini has no persistent cache; restyling relies on the LLM re-sending the previous payload (`format_items`) | README documents `format_items` ("doesn't call Amazon… Claude keeps the data") and no cache. Confirmed bottleneck → this kit adds the 23h SQLite cache. |
| PA-API 5.0 retired May 2026 in favor of Creators API | Houtini README: "replaced Product Advertising API 5.0 when Amazon retired the old endpoint on 15 May 2026." Official Creators API docs are the live docs at affiliate-program.amazon.com/creatorsapi. |
| LwA v3.1 NA `api.amazon.com/auth/o2/token`, v3.2 EU `api.amazon.co.uk/...`, v3.3 FE `api.amazon.co.jp/...`; JSON `client_credentials`, scope `creatorsapi::default`, `expires_in: 3600` | Context7 → official "Using cURL" page. Exact match. |
| Single catalog host `https://creatorsapi.amazon/catalog/v1/`, lowerCamelCase payloads, `x-marketplace` + `marketplace` + `partnerTag` headers/fields | Official docs (GetItems example). Exact match. |
| GetItems returns items unordered; missing ASINs land in a sibling `errors` array | Houtini README troubleshooting + official response shape. Implemented (errors surfaced, omitted ASINs synthesized as `ItemOmittedFromResponse`). |
| MCP TS SDK v2: `McpServer` + `registerTool(name, {inputSchema: zod.object(...), annotations}, handler)`, `serveStdio` from `@modelcontextprotocol/server/stdio`, `zod/v4` | Context7 + DeepWiki (modelcontextprotocol/typescript-sdk). Typechecks clean against installed `@modelcontextprotocol/server@^2`. |
| `node:sqlite` `DatabaseSync` with `{timeout}` busy-timeout, WAL mode | Node v22 API docs via Context7: `timeout` option exists. `PRAGMA busy_timeout` before `journal_mode=WAL` kept as-is. |
| `offersV2.listings[].price.money` / `availability.type` normalization; preserve `detailPageURL`; ASINs as strings | Official resource docs. Kept. |

## Corrections applied to the blueprint

1. **`serveStdio()` returns `StdioServerHandle` (`{ close(): Promise<void> }`) in `@modelcontextprotocol/server@2.x`.** While an older Context7 migration snippet listed a `void` return, the installed SDK's `stdio.d.mts` exports `serveStdio(factory, options?: { onerror? }): StdioServerHandle`. `src/mcp-server.ts` captures the handle for `SIGINT`/`SIGTERM` teardown, passes `onerror`, and hooks `beforeExit`/`exit` to checkpoint SQLite WAL on `stdin` EOF.
2. **v1.1 live-contract verifications (Context7 official Creators API docs):**
   - `GetBrowseNodes` requires `["browseNodes.ancestor", "browseNodes.children"]` (not `browseNodeInfo.*`), returns a singular recursive `ancestor` object plus `children[]`, and enforces max 10 positive numeric IDs per batch.
   - `ResourceNotFoundException` (HTTP 404) / `NoResults` is returned on zero-match `SearchItems`, standalone `GetVariations`, and all-invalid `GetItems` / `GetBrowseNodes` batches; `ThrottleException` (HTTP 429) may return both HTTP `Retry-After` and JSON `retryAfterSeconds`.
   - `offersV2.listings[].dealDetails` returns `accessType`, `badge`, `percentClaimed`, `startTime`, `endTime`, and `earlyAccessDurationInMilliseconds` and is now normalized onto every catalog item.
2. **Credentials are global; only the token endpoint is regional.** The blueprint states a v3.1 credential "will fail auth" with `x-marketplace: www.amazon.de`. Official docs say the opposite: *"Your credentials work globally across all marketplaces — they are not restricted to the region listed above. To call a different marketplace, set the `x-marketplace` header… You will need a valid Partner Tag for the target marketplace and Creators API access approved in that region."* (Houtini's server enforces a stricter region match at startup — a product choice, not an Amazon requirement.) This kit therefore treats marketplace→region as the *default* token-endpoint mapping and adds an optional per-site `credentialRegion` override (`AMAZON_SITES_JSON` / `region` param).
3. **EU marketplace list was missing IE.** Official list: UK, DE, FR, IT, ES, NL, BE, EG, IN, **IE**, PL, SA, SE, TR, AE. Added `www.amazon.ie → EU`.
4. **`GetBrowseNodes` was advertised but not implemented** in the blueprint's client/CLI/MCP. Implemented here as the fourth operation (`amz nodes`, `amazon_get_browse_nodes`), response normalized to id/displayName/ancestors.
5. **Empty-string credential fallback bug.** Blueprint: `process.env[...] ?.trim() ?? process.env.AMAZON_CREDENTIAL_ID` — `??` does not fall through on `""`, so a blanked regional var would produce an empty client ID instead of the generic pair. Fixed with `||`.
6. **Node engine floor.** `DatabaseSync` `timeout` option and `process.loadEnvFile` need recent Node 22; floor raised to `>=22.18.0` (local verification on Node 24.21).

## Claims NOT verified this session (treat with care)

- **Quota math** ("starts at 1 req/sec and 8,640/day, up to 10 req/sec; 10 ASINs = 1 transaction"). Plausible and consistent with PA-API-era behavior and Houtini's "roughly a request a second to start", but the official pages retrieved did not state numbers. The limiter defaults to 1 TPS and is env-tunable (`AMAZON_TPS_*`) — confirm your actual ceiling in Associates Central.
- **24-hour storage limit / April 14, 2026 Associates Operating Agreement wording.** The 23h cache TTL is the safe implementation either way; verify the current agreement text before relying on allowances beyond it.
- **`variationCount` "less than 10"** in the GetVariations parameter table contradicts its own default of 10. This kit keeps 1–10 (matching Houtini and the official examples).
- **Live API behavior** (token mint, search, items, variations, browse nodes, audit, and 23h SQLite caching) has been **verified live** against Amazon Creators API v1 across NA v3.1 (`www.amazon.com`) and EU v3.2 (`www.amazon.de`, `www.amazon.co.uk`). Live verification surfaced and resolved two additional `GetVariations` contract discrepancies: `"variationAttributes"` is not a valid `resources` enum value (returned by default), and `variationSummary` returns `variationDimensions` (array of `{ name, displayName, values }`) rather than singular `variationDimension`. `npm test` covers all mocked + regression paths credential-free.

## Research-tool notes

- Context7: Amazon Creators API (`/websites/affiliate-program_amazon_creatorsapi_en-us`), MCP TS SDK (`/modelcontextprotocol/typescript-sdk`), Node v22 (`/websites/nodejs_latest-v22_x_api`). DeepWiki answered for the MCP SDK; `houtini-ai/amazon-creators-mcp` is **not DeepWiki-indexed** ("Repository not found"), so Houtini facts come from its npm registry README/metadata instead.
- The built-in websearch tool returned HTTP 402 (quota) and Exa hit its free-tier rate limit after two queries; Claude Code, Codex, OpenCode, and Antigravity host configs were fetched from their official docs directly (code.claude.com, developers.openai.com/codex/mcp, opencode.ai/docs/mcp-servers, antigravity.google/docs/mcp).
