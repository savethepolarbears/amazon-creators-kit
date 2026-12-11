# amazon-creators-kit

Unified TypeScript core for the **Amazon Creators API** with two entrypoints over one shared implementation:

- **`amz` CLI** — deterministic flags, JSON output, and exit codes for cron jobs, CI pipelines, and agent harnesses.
- **`amz-mcp`** — a thin stdio MCP server for interactive agents (Claude Code, Codex, OpenCode, Antigravity, Claude Desktop).

Both surfaces share a single local SQLite state file (`~/.cache/amazon-creators-kit/state.sqlite`, `0600`) that holds LwA OAuth tokens, a cross-process rate-limit bucket, and a 23-hour product cache.

> Why not just use [`@houtini/amazon-creators-mcp`](https://github.com/houtini-ai/amazon-creators-mcp)? It is an excellent single-site MCP server for bloggers chatting in Claude Desktop and renders paste-ready HTML cards. It does not provide a CLI, multi-site routing in one process, cross-process token/rate-limit sharing, or a persistent cache. This kit implements those for multi-site, multi-locale programmatic use, and uses Houtini's documented LwA v3.x field handling as a reference. See [docs/REPORT-ANALYSIS.md](docs/REPORT-ANALYSIS.md) for a claim-by-claim verification against official Amazon documentation.

## Features

- **Regional LwA v3.x OAuth** — NA `3.1` (`api.amazon.com/auth/o2/token`), EU `3.2` (`api.amazon.co.uk/auth/o2/token`), FE `3.3` (`api.amazon.co.jp/auth/o2/token`), scope `creatorsapi::default`, 3,600-second bearer tokens cached in SQLite with a 5-minute early-refresh buffer and one automatic retry on HTTP 401.
- **Multi-site routing** — `AMAZON_SITES_JSON` maps aliases (`us-main`, `de-main`, …) to `{ marketplace, partnerTag, credentialRegion? }`. One process serves every configured storefront; callers pass `--site` (CLI) or `site` (MCP).
- **Auto-batching** — `getItems` chunks uncached ASINs into groups of 10 per API call (one transaction per batch).
- **23-hour Associates cache** — prices, availability, and image URLs expire after 23 hours (inside Amazon's 24-hour storage limit). Every normalized item carries `priceTimestampLabel` ("Amazon price as of … UTC") and the Associates disclaimer.
- **Dead/OOS audit** — `amz audit --scan ./content` extracts Amazon links from Markdown/MDX/HTML/JSON/PHP/TXT and reports healthy files with `file:line` coordinates; exits `2` when broken ASINs are found.
- **All four catalog operations** — `SearchItems`, `GetItems`, `GetVariations`, `GetBrowseNodes`, with `offersV2` price/availability normalization, string-safe ASIN handling (ISBNs), and untouched attributed `detailPageURL`s (`rel="nofollow sponsored noopener"`).

## Requirements

- Node.js `>=22.18.0` (uses built-in `node:sqlite` and `process.loadEnvFile`; no native dependencies).
- An approved Amazon Associates account with Creators API access for each marketplace you call. Amazon gates API access on qualifying sales (historically ≥10 shipped sales in the trailing 30 days) — check Associates Central → Tools → Creators API. Credentials are issued per region (v3.1 NA / v3.2 EU / v3.3 FE) by the primary account owner.

## Quickstart

```bash
git clone <your-fork-or-remote> amazon-creators-kit
cd amazon-creators-kit
npm install
cp .env.example .env && chmod 600 .env   # fill in your LwA credentials + sites
npm run build
npm link          # installs `amz` and `amz-mcp` globally

amz sites --json
amz search "packing cubes" --site us-main --max 10 2>/dev/null || amz search "packing cubes" --site us-main
amz items B09B2SBHQK B09B8V1LZ3 --site us-main --json
amz audit --scan ./content --site us-main    # exit 2 if dead/OOS ASINs found
```

### CLI reference

| Command | Description |
|---|---|
| `amz sites [--json]` | List configured site aliases, marketplaces, partner tags, LwA regions |
| `amz search <keywords> [--site][--index][--count][--page][--sort][--min-price][--max-price][--refresh][--json]` | `SearchItems` (max 10/page) |
| `amz items <ASIN...> [--site][--refresh][--json]` | `GetItems`, auto-chunked 10/call, cache-first |
| `amz variations <ASIN> [--site][--count][--page][--refresh][--json]` | `GetVariations` |
| `amz nodes <browseNodeId...> [--site][--refresh][--json]` | `GetBrowseNodes` |
| `amz audit [--scan path...][--asins list][--site][--allow-preorder][--refresh][--no-fail][--json]` | Dead/OOS report; exit `2` on issues unless `--no-fail` |
| `amz mcp` | Start the stdio MCP server |

Global flags: `--site/-s`, `--marketplace`, `--partner-tag`, `--refresh/-r`, `--json/-j`, `--help/-h`.
Exit codes: `0` ok, `1` error, `2` audit findings.

### MCP tools

| Tool | Description |
|---|---|
| `amazon_list_sites` | Configured aliases → marketplace / tag / LwA region |
| `amazon_search_items` | Search the catalog |
| `amazon_get_items` | ASIN lookup, 1–100 ASINs auto-batched |
| `amazon_get_variations` | Child ASINs + price spread |
| `amazon_get_browse_nodes` | Category metadata + ancestor chains |
| `amazon_audit_asins` | Explicit ASINs and/or scanned files → health report |

All tools are read-only (`readOnlyHint: true`). Every tool accepts the same site routing fields: `site` **or** `marketplace` + `partnerTag`.

## Configuration

Copy `.env.example` to `.env` (keep permissions `600`; `.env` is git-ignored) and populate:

- `AMAZON_LWA_NA_CLIENT_ID/SECRET`, `AMAZON_LWA_EU_CLIENT_ID/SECRET`, `AMAZON_LWA_FE_CLIENT_ID/SECRET` — per-region LwA credentials (only the regions you hold).
- `AMAZON_TPS_NA|EU|FE` — transactions-per-second ceiling per region pool (default `1`, max `10`).
- `AMAZON_SITES_JSON` — alias → `{ marketplace, partnerTag, credentialRegion? }`.
- `AMAZON_DEFAULT_SITE` — default alias when none is passed.
- `AMAZON_STATE_DB_PATH` — optional override for the SQLite state file.

**Credential-region semantics (important):** per Amazon's official docs, the token endpoint table only determines *where your token is minted* — credentials work globally across marketplaces. You still need a valid Partner Tag for the target marketplace and Creators API access approved for that region. `credentialRegion` in a site entry defaults to the marketplace's region (`www.amazon.de` → EU) and can be overridden when your issued credentials come from another region.

`AMAZON_ENV_FILE` can point the process at a `.env` outside the repo (used by the host configs in [docs/PROVIDERS.md](docs/PROVIDERS.md)); `AMAZON_SITES_FILE` can point at a JSON file instead of `AMAZON_SITES_JSON`.

## Registering with your agent host

Step-by-step, copy-pasteable configs for **Claude Code**, **Codex CLI / ChatGPT desktop**, **OpenCode**, **Antigravity**, and Claude Desktop are in **[docs/PROVIDERS.md](docs/PROVIDERS.md)** (with matching snippets under `examples/`).

Short version (Claude Code):

```bash
claude mcp add -s user amazon-creators \
  -e AMAZON_ENV_FILE=/ABSOLUTE/PATH/TO/amazon-creators-kit/.env \
  -- node --disable-warning=ExperimentalWarning /ABSOLUTE/PATH/TO/amazon-creators-kit/dist/mcp.js
```

## Associates compliance notes

- Prices/availability/image URLs are cached for **23 hours maximum** — purge with `--refresh` for live checks. ASINs themselves may be stored indefinitely; product *data* may not.
- Always render the price timestamp: every item object includes `priceTimestampLabel` and `associatesDisclaimer`.
- Do not self-host or re-upload Amazon product images; link the returned `imageUrl` / `detailPageURL` as-is.
- Links carry `rel="nofollow sponsored noopener"` (`linkRel` field) and Amazon's attributed `detailPageURL` verbatim.

## Development

```bash
npm run typecheck   # tsc --noEmit
npm test            # node:test via tsx — mocked fetch, no credentials needed
npm run build       # tsc + chmod +x on dist/cli.js, dist/mcp.js
```

Architecture: `src/core/` (config, sqlite-store, creators-client, auditor) is the shared library; `src/cli.ts` and `src/mcp-server.ts` are thin surfaces over it. See [docs/REPORT-ANALYSIS.md](docs/REPORT-ANALYSIS.md) for design rationale and corrections to the original blueprint.

## License

MIT — see [LICENSE](LICENSE). Not affiliated with Amazon. Amazon, Associates, and related marks belong to Amazon.com, Inc. or its affiliates.

Acknowledgements: the LwA v3.x compliance-field handling follows the conventions documented by the Houtini team's MIT-licensed [`@houtini/amazon-creators-mcp`](https://github.com/houtini-ai/amazon-creators-mcp); used here strictly as a behavioral reference. This package ships no code from that project.
