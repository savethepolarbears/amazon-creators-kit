#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runAsinAudit } from "./core/auditor.js";
import { loadConfiguredSites, resolveTargetSite } from "./core/config.js";
import type { NormalizedCatalogItem } from "./core/creators-client.js";
import { AmazonCreatorsClient } from "./core/creators-client.js";
import { CreatorsSqliteStore } from "./core/sqlite-store.js";
import { startMcpStdioServer } from "./mcp-server.js";

const USAGE = `amazon-creators-kit (amz) — Multi-Site Amazon Creators API v1 CLI & MCP

Usage:
  amz sites [--json]
  amz search <keywords> [--site <alias>] [--index All] [--count 10] [--page 1] [--sort Relevance] [--min-price <cents>] [--max-price <cents>] [--refresh] [--json]
  amz items <ASIN...> [--site <alias>] [--refresh] [--json]
  amz variations <ASIN> [--site <alias>] [--count 10] [--page 1] [--refresh] [--json]
  amz nodes <browseNodeId...> [--site <alias>] [--refresh] [--json]
  amz audit [--scan <file-or-dir>...] [--asins <ASIN,ASIN>] [--site <alias>] [--allow-preorder] [--refresh] [--no-fail] [--json]
  amz mcp

Global Target Flags:
  --site, -s          Site alias from AMAZON_SITES_JSON (falls back to AMAZON_DEFAULT_SITE)
  --marketplace       Explicit Amazon marketplace override (e.g. www.amazon.de)
  --partner-tag       Explicit Partner Tag override (e.g. examplede-21)
  --refresh, -r       Bypass 23-hour SQLite cache
  --json, -j          Output structured JSON for jq / pipelines

Exit codes: 0 ok | 1 error | 2 audit found dead/OOS ASINs (unless --no-fail)
`;

function printItemSummary(items: ReadonlyArray<NormalizedCatalogItem>): void {
  if (items.length === 0) {
    console.log("No items returned.");
    return;
  }
  for (const item of items) {
    const priceLabel = item.price?.displayAmount ?? "N/A";
    const stockLabel = item.availability.type ?? "UNKNOWN";
    const cacheTag = item.fromCache ? "cache" : "live";
    console.log(`${item.asin} | ${priceLabel.padEnd(10)} | ${stockLabel.padEnd(15)} | [${cacheTag}] ${item.title ?? "(Untitled)"}`);
    console.log(`  URL: ${item.detailPageURL}`);
    console.log(`  Disclosure: ${item.priceTimestampLabel}`);
  }
}

async function runCli(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      site: { type: "string", short: "s" },
      marketplace: { type: "string" },
      "partner-tag": { type: "string" },
      index: { type: "string" },
      count: { type: "string", short: "c" },
      page: { type: "string", short: "p" },
      sort: { type: "string" },
      "min-price": { type: "string" },
      "max-price": { type: "string" },
      condition: { type: "string" },
      scan: { type: "string", multiple: true },
      asins: { type: "string" },
      "allow-preorder": { type: "boolean", default: false },
      "no-fail": { type: "boolean", default: false },
      refresh: { type: "boolean", short: "r", default: false },
      json: { type: "boolean", short: "j", default: false },
    },
  });

  const subcommand = positionals[0];

  if (values.help || !subcommand) {
    console.log(USAGE);
    return;
  }

  if (subcommand === "mcp") {
    startMcpStdioServer();
    return;
  }

  if (subcommand === "sites") {
    const sites = Array.from(loadConfiguredSites().values());
    if (values.json) {
      console.log(JSON.stringify({ defaultSite: process.env.AMAZON_DEFAULT_SITE ?? null, sites }, null, 2));
      return;
    }
    if (sites.length === 0) {
      console.log("No sites configured. Set AMAZON_SITES_JSON in .env.");
      return;
    }
    for (const s of sites) {
      const def = s.alias === process.env.AMAZON_DEFAULT_SITE ? " (default)" : "";
      console.log(`${s.alias}${def} -> ${s.marketplace} | tag=${s.partnerTag} | LwA=${s.region}`);
    }
    return;
  }

  const store = new CreatorsSqliteStore();
  try {
    const client = new AmazonCreatorsClient(store);
    const target = resolveTargetSite({
      site: values.site,
      marketplace: values.marketplace,
      partnerTag: values["partner-tag"],
    });

    const condition = values.condition as
      | "Any"
      | "New"
      | "Used"
      | "Collectible"
      | "Refurbished"
      | undefined;

    if (subcommand === "search") {
      const keywords = positionals.slice(1).join(" ").trim();
      if (!keywords) {
        throw new Error("Missing search keywords. Usage: amz search \"travel backpack\" --site <alias>");
      }

      const res = await client.searchItems({
        target,
        keywords,
        searchIndex: values.index ?? "All",
        itemCount: values.count ? Number(values.count) : 10,
        itemPage: values.page ? Number(values.page) : 1,
        sortBy: values.sort as
          | "Relevance"
          | "AvgCustomerReviews"
          | "Featured"
          | "NewestArrivals"
          | "Price:HighToLow"
          | "Price:LowToHigh"
          | undefined,
        minPrice: values["min-price"] ? Number(values["min-price"]) : undefined,
        maxPrice: values["max-price"] ? Number(values["max-price"]) : undefined,
        condition,
        refresh: values.refresh,
      });

      if (values.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `Site: ${res.site} (${res.marketplace}, tag=${res.partnerTag}) | Total Matches: ${res.totalResultCount}`
        );
        printItemSummary(res.items);
      }
      return;
    }

    if (subcommand === "items") {
      const rawAsins = positionals
        .slice(1)
        .flatMap((token) => token.split(","))
        .map((s) => s.trim())
        .filter(Boolean);

      if (rawAsins.length === 0) {
        throw new Error("Provide at least one ASIN. Usage: amz items B09B2SBHQK B09B8V1LZ3 --site <alias>");
      }

      const res = await client.getItems({
        target,
        asins: rawAsins,
        condition,
        refresh: values.refresh,
      });

      if (values.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `Site: ${res.site} (${res.marketplace}) | Returned: ${res.returnedCount}/${res.requestedCount} | Cache Hits: ${res.cacheHits} | Live Batches: ${res.apiBatchesExecuted}`
        );
        printItemSummary(res.items);
        for (const err of res.errors) {
          console.error(`ERROR [${err.code}]${err.asin ? ` (${err.asin})` : ""}: ${err.message}`);
        }
      }
      return;
    }

    if (subcommand === "variations") {
      const asin = positionals[1]?.trim();
      if (!asin) {
        throw new Error("Provide a parent or child ASIN. Usage: amz variations B09B2SBHQK --site <alias>");
      }

      const res = await client.getVariations({
        target,
        asin,
        variationCount: values.count ? Number(values.count) : 10,
        variationPage: values.page ? Number(values.page) : 1,
        condition,
        refresh: values.refresh,
      });

      if (values.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `ASIN: ${res.asin} | Total Variations: ${res.variationCount} | Dimensions: ${res.variationDimensions.join(", ") || "N/A"} | Spread: ${res.lowestPriceDisplay ?? "?"} - ${res.highestPriceDisplay ?? "?"}`
        );
        printItemSummary(res.items);
      }
      return;
    }

    if (subcommand === "nodes") {
      const ids = positionals
        .slice(1)
        .flatMap((token) => token.split(","))
        .map((s) => s.trim())
        .filter(Boolean);

      if (ids.length === 0) {
        throw new Error("Provide at least one browse node ID. Usage: amz nodes 7141123011 --site <alias>");
      }

      const res = await client.getBrowseNodes({
        target,
        browseNodeIds: ids,
        refresh: values.refresh,
      });

      if (values.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `Site: ${res.site} (${res.marketplace}) | Returned: ${res.returnedCount}/${res.requestedCount} | From Cache: ${res.fromCache}`
        );
        for (const node of res.browseNodes) {
          const pathLabel = node.ancestorNames.length ? ` (${node.ancestorNames.join(" › ")})` : "";
          console.log(`${node.id} | ${node.displayName ?? "(unnamed)"}${pathLabel}`);
        }
        for (const err of res.errors) {
          console.error(`ERROR [${err.code}]: ${err.message}`);
        }
      }
      return;
    }

    if (subcommand === "audit") {
      const explicitAsins = [
        ...positionals.slice(1),
        ...(values.asins ? values.asins.split(",") : []),
      ]
        .map((a) => a.trim())
        .filter(Boolean);

      const scanPaths = values.scan ?? [];
      if (explicitAsins.length === 0 && scanPaths.length === 0) {
        throw new Error("Provide --scan <path> and/or ASINs via --asins or positional arguments.");
      }

      const report = await runAsinAudit({
        client,
        target,
        explicitAsins,
        scanPaths,
        allowPreorder: values["allow-preorder"],
        refresh: values.refresh,
      });

      if (values.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `Audit [${report.site} / ${report.marketplace}] -> Total: ${report.totalUniqueAsins} | Healthy: ${report.healthyCount} | OOS: ${report.outOfStockCount} | Dead: ${report.deadCount} (API batches: ${report.apiBatchesExecuted}, cache hits: ${report.cacheHits})`
        );
        for (const entry of report.entries) {
          if (entry.status === "HEALTHY") continue;
          const loc =
            entry.occurrences.length > 0
              ? ` @ ${entry.occurrences.map((o) => `${o.file}:${o.line}`).join(", ")}`
              : "";
          console.log(`[${entry.status}] ${entry.asin} — ${entry.reason}${loc}`);
        }
      }

      if (report.hasIssues && !values["no-fail"]) {
        process.exitCode = 2;
      }
      return;
    }

    throw new Error(`Unknown subcommand '${subcommand}'. Run 'amz --help' for usage.`);
  } finally {
    store.close();
  }
}

runCli().catch((err: unknown) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
