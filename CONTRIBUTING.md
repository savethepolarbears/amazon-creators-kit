# Contributing

## Setup

```bash
git clone https://github.com/savethepolarbears/amazon-creators-kit.git
cd amazon-creators-kit
npm install
cp .env.example .env && chmod 600 .env   # optional — tests mock the API
npm run typecheck && npm test && npm run build
```

Requirements: Node.js `>=22.18.0`. No native dependencies.

## Ground rules

- **One core, two surfaces.** Business logic lives in `src/core/`; `src/cli.ts` and `src/mcp-server.ts` must stay thin. A feature added to one surface should be reachable from the other unless it is inherently CLI-only (exit codes, file scanning) or MCP-only.
- **No secrets in the repo.** `.env` is git-ignored; never commit credentials, tokens, or `state.sqlite`. Tests must run credential-free (mock `fetch`, as in `tests/core.test.ts`).
- **Associates compliance is load-bearing.** Respect the 23-hour cache ceiling, always emit `priceTimestampLabel` + `associatesDisclaimer`, preserve Amazon's attributed `detailPageURL` verbatim, and keep `rel="nofollow sponsored noopener"` on outbound links. Changes weakening these need explicit justification against the current Associates Operating Agreement.
- **Keep stdout pure in the MCP server.** Protocol frames go to stdout; diagnostics go to stderr (`console.error`) only.
- Unit tests must be requirement-driven: happy path, batching/rate-limit behavior, error surfacing (sibling `errors`, omitted ASINs), and cache transitions (`live → cache hit → expired`).

## Before opening a PR

```bash
npm run typecheck
npm test
npm run build && node dist/cli.js --help
```

If you changed region/marketplace mappings, update `MARKETPLACE_TO_REGION`, `.env.example`, and `docs/REPORT-ANALYSIS.md` in the same PR, citing the official Amazon docs page you verified against.

## Live smoke test (maintainers with credentials)

```bash
cp .env.example .env && chmod 600 .env   # real LwA credentials + AMAZON_SITES_JSON
npm run build
./dist/cli.js items B09B2SBHQK --json    # apiBatchesExecuted: 1
./dist/cli.js items B09B2SBHQK --json    # cacheHits: 1, apiBatchesExecuted: 0
printf '%s\n%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke","version":"0.0.1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node dist/mcp.js
```
