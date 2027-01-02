# amazon-creators-kit

[![CI](https://github.com/savethepolarbears/amazon-creators-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/savethepolarbears/amazon-creators-kit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/amazon-creators-kit)](https://www.npmjs.com/package/amazon-creators-kit)
[![Release](https://img.shields.io/github/v/release/savethepolarbears/amazon-creators-kit?sort=semver)](https://github.com/savethepolarbears/amazon-creators-kit/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >=22.18](https://img.shields.io/badge/node-%3E%3D22.18.0-brightgreen.svg)](https://nodejs.org)
[![MCP SDK v2](https://img.shields.io/badge/MCP%20SDK-v2-purple.svg)](https://modelcontextprotocol.io)
[![Discussions](https://img.shields.io/github/discussions/savethepolarbears/amazon-creators-kit)](https://github.com/savethepolarbears/amazon-creators-kit/discussions)

Unified TypeScript **CLI (`amz`)** and **Model Context Protocol (MCP) server (`amz-mcp`)** for the **Amazon Creators API v1** — the official replacement for Amazon Product Advertising API (**PA-API 5.0**):

- **`amz` CLI** — deterministic Zod-validated flags, `--json` output, and semantic exit codes for cron jobs, CI pipelines, and agent harnesses.
- **`amz-mcp`** — a thin stdio **Model Context Protocol (MCP)** server for AI coding agents and assistants (**Claude Code**, **OpenAI Codex**, **OpenCode**, **Google Antigravity**, and **Claude Desktop**).

Both surfaces share a single local SQLite state file (`~/.cache/amazon-creators-kit/state.sqlite`, hardened `0600` across `.sqlite`, `-wal`, and `-shm`) storing Login with Amazon (LwA) v3.x OAuth tokens, a cross-process rate-limit bucket, and a 23-hour Associates-compliant product cache.

> **Why not just use [`@houtini/amazon-creators-mcp`](https://github.com/houtini-ai/amazon-creators-mcp)?** Houtini's server is a great single-site MCP server for bloggers chatting in Claude Desktop. It does not provide a CLI, multi-site routing in one process, cross-process token/rate-limit sharing, a persistent cache, or automated dead/out-of-stock/untagged link auditing. `amazon-creators-kit` implements those for multi-site, multi-locale publishing workflows. See [docs/REPORT-ANALYSIS.md](docs/REPORT-ANALYSIS.md) for a claim-by-claim verification against official Amazon Creators API v1 documentation.

---

## Features

- **Regional LwA v3.x OAuth** — NA `3.1` (`api.amazon.com/auth/o2/token`), EU `3.2` (`api.amazon.co.uk/auth/o2/token`), FE `3.3` (`api.amazon.co.jp/auth/o2/token`), scope `creatorsapi::default`. 1-hour bearer tokens are cached in SQLite keyed by `(region, client_id_hash)` with a 5-minute early-refresh buffer and automatic 401 refresh.
- **Multi-site routing & partial overrides** — `AMAZON_SITES_JSON` maps aliases (`us-main`, `de-main`, `uk-main`, …) to `{ marketplace, partnerTag, credentialRegion? }`. One process serves every storefront; callers pass `--site` (CLI) or `site` (MCP), with optional `--marketplace`, `--partner-tag`, or `--region` overrides.
- **Credential-scoped cross-process rate limiting** — Paced across concurrent CLI and MCP processes using SQLite `BEGIN IMMEDIATE` slot reservation keyed by `(client_id_hash, marketplace)` so multiple partner tags sharing one Associates account never multiply TPS and trigger HTTP 429s.
- **Resilient Creators API v1 client** — Handles `ResourceNotFoundException` / `NoResults` gracefully (empty result sets instead of crashes), honors `Retry-After` headers and `retryAfterSeconds` on HTTP 429, and retries transient `5xx` / timeout failures with bounded jittered backoff.
- **23-hour Associates-compliant cache** — Prices, availability, deals, and image URLs expire after 23 hours (inside Amazon's 24-hour storage limit), isolated by item `condition`, and purged automatically on startup or on demand via `amz cache:purge`.
- **All four Creators API v1 catalog operations** — `SearchItems`, `GetItems` (auto-batched 10 ASINs/call), `GetVariations`, and `GetBrowseNodes` (auto-batched 10 IDs/call with `browseNodes.ancestor` recursive ladder unwinding and `browseNodes.children`), plus `offersV2` pricing, `dealDetails`, ISBN-safe string ASINs, and untouched `detailPageURL`s (`rel="nofollow sponsored noopener"`).
- **Affiliate link & stock auditor** — `amz audit --scan ./content` scans Markdown, MDX, HTML, JSON, JSX/TSX, PHP, and TXT files for Amazon URLs and ASIN attributes (`data-asin`, `asin`, `productAsin`, …), flags `DEAD_OR_INACCESSIBLE`, `OUT_OF_STOCK`, `WRONG_MARKETPLACE`, `MISSING_TAG`, `TAG_MISMATCH`, and `NON_BUY_BOX_ONLY` with `file:line` coordinates, and exits `2` when broken/OOS ASINs are found. Explicit plain-text ASIN lists use `--asin-file`.
- **Security-first MCP server** — `amazon_audit_asins` enforces a workspace path jail (`AMAZON_AUDIT_ROOT` / `cwd`), skips symlinks and files >5 MiB, and omits clean healthy items by default to keep agent context windows lean.

---

## Requirements

- **Node.js `>=22.18.0`** (uses built-in `node:sqlite` and `process.loadEnvFile`; zero native C++ build dependencies).
- An approved **Amazon Associates** account with **Creators API** access for each marketplace you call (check Associates Central → Tools → Creators API).

---

## Quickstart

### Install from npm (recommended)

```bash
# Install global `amz` CLI and `amz-mcp` stdio MCP server
npm install -g amazon-creators-kit

# Or run the MCP server directly without global install
npx -y amazon-creators-kit
```

Create a `.env` file (`chmod 600 .env`; see [`.env.example`](.env.example)) with your Creators API credentials and `AMAZON_SITES_JSON`, then verify:

```bash
# Verify configuration & live API connectivity
amz sites --json
amz doctor --site us-main

# Search, lookup, browse categories, and audit content
amz search "packing cubes" --site us-main --count 10
amz items B09B2SBHQK B09B8V1LZ3 --site us-main --json
amz nodes 283155 --site us-main --json
amz audit --scan ./content --site us-main    # exit 2 if dead/OOS ASINs found
```

<details>
<summary>Or install from source</summary>

```bash
git clone https://github.com/savethepolarbears/amazon-creators-kit.git
cd amazon-creators-kit
npm install
cp .env.example .env && chmod 600 .env
npm run build
npm link
```

</details>

> **Node 22 note:** Global `amz` / `amz-mcp` shims on Node 22 may print `ExperimentalWarning: SQLite is an experimental feature` to `stderr`. Set `export NODE_OPTIONS=--disable-warning=ExperimentalWarning` (or upgrade to Node 24+) to silence it.

---

## CLI Reference (`amz`)

| Command | Description |
| --- | --- |
| `amz sites [--json]` | List configured site aliases, marketplaces, partner tags, and LwA regions |
| `amz doctor [--site][--region][--json]` | Mint a live LwA OAuth token and run a minimal 1-item `SearchItems` eligibility probe |
| `amz search <keywords> [--site][--index][--browse-node][--brand][--merchant][--count][--page][--sort][--min-price][--max-price][--min-rating][--min-saving][--delivery][--condition][--refresh][--json]` | `SearchItems` (1–10 items/page, `minPrice <= maxPrice` validated, optional category/brand/rating/delivery filters) |
| `amz items <ASIN...> [--site][--condition][--refresh][--json]` | `GetItems`, auto-chunked 10/call, condition-isolated 23h cache |
| `amz variations <ASIN> [--site][--count][--page][--condition][--refresh][--json]` | `GetVariations` with price spread (with page-item fallback) & child ASINs |
| `amz nodes <browseNodeId...> [--site][--refresh][--json]` | `GetBrowseNodes`, auto-chunked 10/call, recursive `ancestor` ladder + `children` |
| `amz audit [--scan path...][--asin-file path...][--asins list][--site][--allow-preorder][--offline][--fail-on-warnings][--issues-only][--max-occurrences N][--refresh][--no-fail][--json]` | Dead/OOS + wrong-marketplace/tag-mismatch/shortlink audit (`--offline` runs zero-quota without credentials); exits `2` on issues unless `--no-fail` |
| `amz cache:stats [--json]` | Report SQLite cache entry count and active LwA token count (read-only) |
| `amz cache:purge [--expired-only] [--json]` | Purge cached responses across **all sites**. Use `--expired-only` to retain live rows. Site and target filters are rejected. Tokens and rate-limit state are preserved. |
| `amz mcp` | Start the stdio MCP server |

**Global flags:** `--site/-s`, `--marketplace`, `--partner-tag`, `--region`, `--refresh/-r`, `--json/-j`, `--version/-v`, `--help/-h`.

**Exit codes:** `0` ok | `1` error or invalid arguments | `2` audit found dead or out-of-stock ASINs (unless `--no-fail`).

---

## MCP Tools (`amz-mcp`)

| Tool | Description |
| --- | --- |
| `amazon_list_sites` | Configured site aliases → marketplace, partner tag, and LwA credential region |
| `amazon_doctor` | Mint a live LwA token and run a 1-item `SearchItems` eligibility probe + cache stats |
| `amazon_search_items` | Search the catalog (`SearchItems`) with `offersV2` prices, `dealDetails`, and optional category/brand/rating/delivery filters |
| `amazon_get_items` | Auto-batched ASIN lookup (1–100 ASINs, 10 per API call) |
| `amazon_get_variations` | Child ASIN variations, dimensions, and price spread |
| `amazon_get_browse_nodes` | Category metadata, recursive ancestor chains, and direct child nodes (1–100 IDs, auto-chunked) |
| `amazon_audit_asins` | Audit explicit ASINs, `--asin-file` lists, and/or workspace files (jailed to `AMAZON_AUDIT_ROOT` / `cwd`; supports `offline: true` and `includeHealthy: false` by default) |

All seven tools declare `readOnlyHint: true`, `destructiveHint: false`, and `idempotentHint: true`, and return both `structuredContent` and JSON text content. Every catalog tool accepts `site`, `marketplace`, `partnerTag`, and `region`.

---

## Configuration

Copy `.env.example` to `.env` (`chmod 600 .env`; `.env` is git-ignored) and configure:

- `AMAZON_NA_CREDENTIAL_ID` / `AMAZON_NA_CREDENTIAL_SECRET` (NA v3.1), `AMAZON_EU_CREDENTIAL_*` (EU v3.2), `AMAZON_FE_CREDENTIAL_*` (FE v3.3) — match the **Credential ID** and **Credential Secret** shown in Associates Central → Tools → Creators API (the **Application** / **Application ID** fields are UI metadata only and are not needed by the API). Legacy `AMAZON_LWA_<REGION>_CLIENT_ID/SECRET` and generic `AMAZON_CREDENTIAL_ID/SECRET` names are also accepted as aliases.
- `AMAZON_TPS_NA|EU|FE` — transactions-per-second ceiling per region credential pool (default `1`, max `10`).
- `AMAZON_SITES_JSON` — JSON map of `alias -> { marketplace, partnerTag, credentialRegion? }`. Bare (`amazon.de`) and uppercase (`WWW.AMAZON.COM`) domains are automatically normalized.
- `AMAZON_DEFAULT_SITE` — default alias when `--site` / `site` is omitted.
- `AMAZON_STATE_DB_PATH` — optional override for the shared SQLite state file.
- `AMAZON_AUDIT_ROOT` — optional directory root restricting MCP `amazon_audit_asins` file scanning (defaults to `process.cwd()`).
- `AMAZON_ENV_FILE` / `AMAZON_SITES_FILE` — optional file paths for loading `.env` or sites JSON from outside the repository. When `AMAZON_ENV_FILE` is unset, `.env` is auto-discovered from `process.cwd()`, then the package root, then `~/.config/amazon-creators-kit/.env`.

**Credential-region semantics:** Per Amazon's official docs, the regional LwA endpoint only selects *where your OAuth token is minted* — credentials work globally across marketplaces as long as you hold a valid Partner Tag and approved Creators API access for the target region.

---

## Registering with Your Agent Host

For a standalone plugin with two shared skills, run `npm run plugin:check` then `npm run plugin:pack`. Follow the [local plugin guide](PLUGIN.md) for installation, offline checks and regression review. Choose either a plugin or a direct MCP registration per client.

In Claude Code (2.1.275+), install directly from the GitHub marketplace in one step:

```text
/plugin install amazon-creators-kit --marketplace savethepolarbears/amazon-creators-kit
```

Step-by-step, copy-pasteable configs for **Claude Code**, **Codex CLI / ChatGPT desktop**, **OpenCode**, **Google Antigravity**, and **Claude Desktop** live in **[docs/PROVIDERS.md](docs/PROVIDERS.md)** with ready-to-copy snippets under [`examples/`](examples/).

Quick example (Claude Code via `npx`):

```bash
claude mcp add -s user amazon-creators \
  -e AMAZON_ENV_FILE=/ABSOLUTE/PATH/TO/.env \
  -- npx -y amazon-creators-kit
```

---

## Associates Operating Agreement Compliance

- **23-hour maximum cache TTL** — product prices, availability, deals, and image URLs expire after 23 hours and are physically purged on store startup or via `amz cache:purge`.
- **Mandatory price timestamps & disclaimers** — every normalized item includes `priceTimestampLabel` (`"Amazon price as of DD Mon YYYY, HH:MM UTC"`) and `associatesDisclaimer`.
- **Untouched attributed URLs & image links** — never self-host Amazon images; render `imageUrl` and `detailPageURL` verbatim with `rel="nofollow sponsored noopener"` (`linkRel`).

---

## Migrating from PA-API 5.0 to Amazon Creators API v1

If you are migrating scripts, affiliate plugins, or AI workflows off Amazon **PA-API 5.0**, `amazon-creators-kit` handles every breaking contract change out of the box:

| Area | Legacy PA-API 5.0 | Amazon Creators API v1 (`amazon-creators-kit`) |
| --- | --- | --- |
| **Authentication** | AWS SigV4 (`Access Key` + `Secret Key` per request) | Regional **Login with Amazon (LwA) v3.x OAuth** (`Credential ID` + `Credential Secret`, cached 1h bearer token) |
| **Offers & Pricing** | `Offers.Listings.*` | `offersV2.listings.*` including `dealDetails`, `isBuyBoxWinner`, and `availability` |
| **Browse Nodes** | Flat parent lookup | `browseNodes.ancestor` (recursive linked object unwound automatically) + `browseNodes.children` |
| **Variations** | `VariationSummary.VariationDimension` | `variationSummary.variationDimensions` object arrays (`{ name, displayName, values }`) |
| **Empty Search / Standalone ASIN** | Empty array or error code | HTTP 404 `ResourceNotFoundException` normalized cleanly to `items: []` |
| **Multi-Site Rate Limiting** | Per-process sleep / ad-hoc retries | Cross-process SQLite slot reservation keyed by `(client_id_hash, marketplace)` + `Retry-After` handling |

---

## Automated Affiliate Link Auditing in GitHub Actions

Use `amz audit` in any blog, Astro, Next.js, Hugo, or WordPress content repository to catch dead ASINs, out-of-stock products, wrong-marketplace URLs, and missing/mismatched `?tag=` attribution on a weekly schedule:

```yaml
name: Weekly Amazon Affiliate Audit
on:
  schedule:
    - cron: "0 8 * * 1" # Mondays 08:00 UTC
  workflow_dispatch:

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - name: Audit Markdown & MDX affiliate links
        env:
          AMAZON_NA_CREDENTIAL_ID: ${{ secrets.AMAZON_NA_CREDENTIAL_ID }}
          AMAZON_NA_CREDENTIAL_SECRET: ${{ secrets.AMAZON_NA_CREDENTIAL_SECRET }}
          AMAZON_SITES_JSON: ${{ secrets.AMAZON_SITES_JSON }}
          NODE_OPTIONS: --disable-warning=ExperimentalWarning
        run: npx -y -p amazon-creators-kit amz audit --scan ./content --site us-main --json
```

`amz audit` exits `0` when all links are healthy and `2` when dead or out-of-stock ASINs are detected (pass `--no-fail` to report without failing the workflow).

---

## FAQ & Common Gotchas

### What is the difference between Application ID and Credential ID in Associates Central?
In **Associates Central → Tools → Creators API**, Amazon displays four fields: **Application**, **Application ID**, **Credential ID**, and **Credential Secret**. Only **Credential ID** (`AMAZON_<REGION>_CREDENTIAL_ID`) and **Credential Secret** (`AMAZON_<REGION>_CREDENTIAL_SECRET`) are used by the LwA OAuth endpoint. Application name and Application ID are UI metadata only.

### Why do I get HTTP 429 rate-limit errors when running multiple affiliate sites?
Amazon enforces Creators API TPS quotas per Associates credential pool and marketplace — **not** per tracking tag (`partnerTag`). `amazon-creators-kit` keys its SQLite rate-limit bucket on `(client_id_hash, marketplace)` so multiple partner tags sharing one account never exceed your `AMAZON_TPS_<REGION>` ceiling across concurrent CLI or MCP processes.

### Why did my `GetBrowseNodes` or `GetVariations` call fail with HTTP 400 / 404?
Amazon's live Creators API v1 rejects item-level `browseNodeInfo.*` strings on `GetBrowseNodes` (valid resources are `browseNodes.ancestor` and `browseNodes.children`) and rejects `"variationAttributes"` in `GetVariations` `resources`. Zero-match searches and standalone ASIN variation lookups also return HTTP 404 `ResourceNotFoundException`. All of these are handled automatically in `src/core/creators-client.ts`.

### Is caching Amazon prices in SQLite compliant with the Associates Operating Agreement?
Yes — Amazon permits caching product pricing and availability for up to 24 hours. `amazon-creators-kit` enforces a strict **23-hour** TTL, physically purges expired rows on startup (and via `amz cache:purge`), emits UTC `priceTimestampLabel` + `associatesDisclaimer` on every item, and preserves `detailPageURL` and `imageUrl` verbatim.

---

## Discovery & Ecosystem Metadata

- **npm package:** [`amazon-creators-kit`](https://www.npmjs.com/package/amazon-creators-kit) (`npx -y amazon-creators-kit` / `npm i -g amazon-creators-kit`)
- **Official MCP Registry manifest:** [`server.json`](server.json) (`io.github.savethepolarbears/amazon-creators-kit`)
- **Glama directory manifest:** [`glama.json`](glama.json)
- **LLM & AI crawler index:** [`llms.txt`](llms.txt)
- **API contract verification report:** [`docs/REPORT-ANALYSIS.md`](docs/REPORT-ANALYSIS.md)

---

## Development

```bash
npm run typecheck   # tsc --noEmit
npm test            # node:test via tsx (mocked fetch — no credentials needed)
npm run build       # tsc + chmod +x on dist/cli.js and dist/mcp.js
```

Architecture: `src/core/` (`schemas.ts`, `config.ts`, `sqlite-store.ts`, `creators-client.ts`, `auditor.ts`) is the shared library; `src/cli.ts` and `src/mcp-server.ts` are thin surfaces over it.

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [CHANGELOG.md](CHANGELOG.md).

---

## License

MIT — see [LICENSE](LICENSE). Not affiliated with Amazon. Amazon, Amazon Associates, and related marks belong to Amazon.com, Inc. or its affiliates.

Acknowledgements: the LwA v3.x compliance-field handling references conventions documented by the MIT-licensed [`@houtini/amazon-creators-mcp`](https://github.com/houtini-ai/amazon-creators-mcp) project; this repository ships no code from that project.
