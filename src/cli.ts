#!/usr/bin/env node
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import * as z from "zod/v4";
import { runAsinAudit } from "./core/auditor.js";
import {
  loadConfiguredSites,
  resolveStateDbPath,
  resolveTargetSite,
  resolveTargetSiteConfig,
} from "./core/config.js";
import type { NormalizedCatalogItem } from "./core/creators-client.js";
import { AmazonCreatorsClient } from "./core/creators-client.js";
import {
  AuditInputSchema,
  GetBrowseNodesInputSchema,
  GetItemsInputSchema,
  GetVariationsInputSchema,
  RegionSchema,
  SearchInputSchema,
} from "./core/schemas.js";
import { CreatorsSqliteStore } from "./core/sqlite-store.js";
import { startMcpStdioServer } from "./mcp-server.js";
import { readPackageVersion } from "./project-root.js";

const VERSION = readPackageVersion();

const USAGE = `amazon-creators-kit (amz) v${VERSION} — Multi-Site Amazon Creators API v1 CLI & MCP

Usage:
  amz sites [--json]
  amz search <keywords> [--site <alias>] [--index All] [--browse-node <id>] [--brand <name>] [--merchant All|Amazon] [--count 10] [--page 1] [--sort Relevance] [--min-price <cents>] [--max-price <cents>] [--min-rating 1-4] [--min-saving 1-99] [--delivery Prime,...] [--condition Any] [--refresh] [--json]
  amz items <ASIN...> [--site <alias>] [--condition Any] [--refresh] [--json]
  amz variations <ASIN> [--site <alias>] [--count 10] [--page 1] [--condition Any] [--refresh] [--json]
  amz nodes <browseNodeId...> [--site <alias>] [--refresh] [--json]
  amz audit [--scan <file-or-dir>...] [--asin-file <path>...] [--asins <ASIN,ASIN>] [--site <alias>] [--allow-preorder] [--offline] [--fail-on-warnings] [--issues-only] [--max-occurrences 20] [--refresh] [--no-fail] [--json]
  amz doctor [--site <alias>] [--region NA|EU|FE] [--json]
  amz cache:stats [--json]
  amz cache:purge [--expired-only] [--json]  (all sites, no target flags)
  amz mcp

Global Target Flags:
  --site, -s          Site alias from AMAZON_SITES_JSON (falls back to AMAZON_DEFAULT_SITE)
  --marketplace       Amazon marketplace override (e.g. www.amazon.de or amazon.de)
  --partner-tag       Amazon Associates Partner Tag override (e.g. examplede-21)
  --region            LwA v3.x credential region override (NA | EU | FE)
  --refresh, -r       Bypass 23-hour SQLite cache
  --json, -j          Output structured JSON for jq / pipelines
  --version, -v       Print version and exit
  --help, -h          Print this help message

Exit codes: 0 ok | 1 error | 2 audit found issues (unless --no-fail)
`;

const TARGET_OPTIONS = ["site", "marketplace", "partner-tag", "region", "json"] as const;

const SUBCOMMAND_ALLOWED_OPTIONS: Record<string, ReadonlySet<string>> = {
  mcp: new Set([]),
  sites: new Set(["json"]),
  "cache:stats": new Set(["json"]),
  "cache:purge": new Set(["expired-only", "json"]),
  doctor: new Set([...TARGET_OPTIONS]),
  search: new Set([
    ...TARGET_OPTIONS,
    "index",
    "browse-node",
    "brand",
    "merchant",
    "count",
    "page",
    "sort",
    "min-price",
    "max-price",
    "min-rating",
    "min-saving",
    "delivery",
    "condition",
    "refresh",
  ]),
  items: new Set([...TARGET_OPTIONS, "condition", "refresh"]),
  variations: new Set([...TARGET_OPTIONS, "count", "page", "condition", "refresh"]),
  nodes: new Set([...TARGET_OPTIONS, "refresh"]),
  audit: new Set([
    ...TARGET_OPTIONS,
    "scan",
    "asin-file",
    "asins",
    "allow-preorder",
    "offline",
    "fail-on-warnings",
    "issues-only",
    "max-occurrences",
    "no-fail",
    "refresh",
  ]),
};

function assertAllowedOptions(
  subcommand: string,
  tokens: ReadonlyArray<{ kind: string; name?: string }>,
  allowed: ReadonlySet<string>
): void {
  const unsupported = tokens
    .filter((token) => token.kind === "option" && token.name && !allowed.has(token.name))
    .map((token) => `--${token.name}`);
  if (unsupported.length > 0) {
    const unique = Array.from(new Set(unsupported));
    throw new Error(
      `Unsupported option(s) for '${subcommand}': ${unique.join(", ")}. Run 'amz --help' for usage.`
    );
  }
}

function parseStrictIntFlag(flagName: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer for --${flagName}: '${raw}'`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Integer out of range for --${flagName}: '${raw}'`);
  }
  return num;
}

function formatZodError(err: z.ZodError): string {
  return err.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${path}${issue.message}`;
    })
    .join("; ");
}

function parseOrThrow<TSchema extends z.ZodType>(
  schema: TSchema,
  input: unknown
): z.infer<TSchema> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new Error(`Invalid arguments: ${formatZodError(parsed.error)}`);
  }
  return parsed.data;
}

function printItemSummary(items: ReadonlyArray<NormalizedCatalogItem>): void {
  if (items.length === 0) {
    console.log("No items returned.");
    return;
  }
  for (const item of items) {
    const priceLabel = item.violatesMAP
      ? "MAP"
      : (item.price?.displayAmount ?? "N/A");
    const stockLabel = item.availability.type ?? "UNKNOWN";
    const cacheTag = item.fromCache ? "cache" : "live";
    const dealLabel = item.deal?.badge ?? item.deal?.accessType ?? null;
    const dealTag = dealLabel ? ` {${dealLabel}}` : "";
    const stdTag = item.standardPrice?.displayAmount
      ? ` (std: ${item.standardPrice.displayAmount})`
      : "";
    console.log(
      `${item.asin} | ${priceLabel.padEnd(10)} | ${stockLabel.padEnd(15)} | [${cacheTag}]${dealTag}${stdTag} ${item.title ?? "(Untitled)"}`
    );
    console.log(`  URL: ${item.detailPageURL}`);
    console.log(`  Disclosure: ${item.priceTimestampLabel}`);
  }
}

async function runCli(): Promise<void> {
  const { values, positionals, tokens } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    tokens: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
      site: { type: "string", short: "s" },
      marketplace: { type: "string" },
      "partner-tag": { type: "string" },
      region: { type: "string" },
      index: { type: "string" },
      "browse-node": { type: "string" },
      brand: { type: "string" },
      merchant: { type: "string" },
      count: { type: "string", short: "c" },
      page: { type: "string", short: "p" },
      sort: { type: "string" },
      "min-price": { type: "string" },
      "max-price": { type: "string" },
      "min-rating": { type: "string" },
      "min-saving": { type: "string" },
      delivery: { type: "string", multiple: true },
      condition: { type: "string" },
      scan: { type: "string", multiple: true },
      "asin-file": { type: "string", multiple: true },
      asins: { type: "string" },
      "allow-preorder": { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      "fail-on-warnings": { type: "boolean", default: false },
      "issues-only": { type: "boolean", default: false },
      "max-occurrences": { type: "string" },
      "no-fail": { type: "boolean", default: false },
      "expired-only": { type: "boolean", default: false },
      refresh: { type: "boolean", short: "r", default: false },
      json: { type: "boolean", short: "j", default: false },
    },
  });

  if (values.version) {
    console.log(VERSION);
    return;
  }

  const subcommand = positionals[0];

  if (values.help || !subcommand) {
    console.log(USAGE);
    return;
  }

  const allowedForSubcommand = SUBCOMMAND_ALLOWED_OPTIONS[subcommand];
  if (!allowedForSubcommand) {
    throw new Error(`Unknown subcommand '${subcommand}'. Run 'amz --help' for usage.`);
  }

  if (subcommand === "cache:purge") {
    // Opening the store already purges expired entries. Reject ambiguous scope first.
    const unsupported = tokens.some(
      (token) => token.kind === "option" && token.name !== "expired-only" && token.name !== "json"
    );
    if (positionals.length !== 1 || unsupported) {
      throw new Error("cache:purge applies to all sites. Usage: amz cache:purge [--expired-only] [--json]");
    }
    const store = new CreatorsSqliteStore();
    try {
      const dbPath = resolveStateDbPath();
      const removed = values["expired-only"] ? store.purgeExpiredCache() : store.purgeAllCache();
      const stats = store.getCacheStats();
      const payload = {
        dbPath,
        mode: values["expired-only"] ? "expired-only" : "all",
        removedEntries: removed,
        remainingEntries: stats.totalEntries,
        activeTokensPreserved: stats.activeTokens,
      };
      if (values.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(
          `Purged ${removed} cached response(s) (${payload.mode}). Remaining cache entries: ${stats.totalEntries} | Active LwA tokens preserved: ${stats.activeTokens}.`
        );
      }
      return;
    } finally {
      store.close();
    }
  }

  assertAllowedOptions(subcommand, tokens, allowedForSubcommand);

  if (subcommand === "mcp") {
    if (positionals.length !== 1) {
      throw new Error("Usage: amz mcp");
    }
    startMcpStdioServer();
    return;
  }

  if (subcommand === "sites") {
    if (positionals.length !== 1) {
      throw new Error("Usage: amz sites [--json]");
    }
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

  if (subcommand === "cache:stats") {
    if (positionals.length !== 1) {
      throw new Error("Usage: amz cache:stats [--json]");
    }
    const dbPath = resolveStateDbPath();
    if (!existsSync(dbPath)) {
      const payload = {
        dbPath,
        exists: false,
        totalEntries: 0,
        expiredEntries: 0,
        activeTokens: 0,
      };
      if (values.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`State DB does not exist yet (${dbPath}). Cached entries: 0 | Active LwA tokens: 0.`);
      }
      return;
    }
    const store = new CreatorsSqliteStore(dbPath);
    try {
      const stats = store.getCacheStats();
      const payload = { dbPath, exists: true, ...stats };
      if (values.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(
          `State DB: ${dbPath} | Cached entries: ${stats.totalEntries} (expired: ${stats.expiredEntries}) | Active LwA tokens: ${stats.activeTokens}.`
        );
      }
      return;
    } finally {
      store.close();
    }
  }

  const parsedRegion = values.region
    ? parseOrThrow(RegionSchema, values.region.trim().toUpperCase())
    : undefined;

  if (subcommand === "audit" && values.offline) {
    const explicitAsins = [
      ...positionals.slice(1),
      ...(values.asins ? values.asins.split(",") : []),
    ]
      .map((a) => a.trim())
      .filter(Boolean);

    const scanPaths = values.scan ?? [];
    const asinFiles = values["asin-file"] ?? [];
    if (explicitAsins.length === 0 && scanPaths.length === 0 && asinFiles.length === 0) {
      throw new Error(
        "Provide --scan <path>, --asin-file <path>, and/or ASINs via --asins or positional arguments."
      );
    }

    const validated = parseOrThrow(AuditInputSchema, {
      site: values.site,
      marketplace: values.marketplace,
      partnerTag: values["partner-tag"],
      region: parsedRegion,
      asins: explicitAsins.length > 0 ? explicitAsins : undefined,
      scanPaths: scanPaths.length > 0 ? scanPaths : undefined,
      asinFiles: asinFiles.length > 0 ? asinFiles : undefined,
      allowPreorder: values["allow-preorder"],
      offline: true,
      failOnWarnings: values["fail-on-warnings"],
      includeHealthy: !values["issues-only"],
      maxOccurrencesPerAsin: parseStrictIntFlag("max-occurrences", values["max-occurrences"]) ?? 20,
      refresh: values.refresh,
    });

    const target = resolveTargetSiteConfig({
      site: values.site,
      marketplace: values.marketplace,
      partnerTag: values["partner-tag"],
      region: parsedRegion,
    });

    const report = await runAsinAudit({
      target,
      explicitAsins: validated.asins,
      scanPaths: validated.scanPaths,
      asinFiles: validated.asinFiles,
      allowPreorder: validated.allowPreorder,
      offline: true,
      failOnWarnings: validated.failOnWarnings,
      includeHealthy: validated.includeHealthy,
      maxOccurrencesPerAsin: validated.maxOccurrencesPerAsin,
      refresh: false,
    });

    printAuditReport(report, values.json);
    if (report.hasIssues && !values["no-fail"]) {
      process.exitCode = 2;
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
      region: parsedRegion,
    });

    if (subcommand === "doctor") {
      if (positionals.length !== 1) {
        throw new Error("Usage: amz doctor [--site <alias>] [--region NA|EU|FE] [--json]");
      }
      const res = await client.runDoctorCheck(target);
      const stats = store.getCacheStats();
      const output = {
        ...res,
        stateDbPath: resolveStateDbPath(),
        cacheEntries: stats.totalEntries,
        activeTokens: stats.activeTokens,
      };
      if (values.json) {
        console.log(JSON.stringify(output, null, 2));
      } else {
        const statusLabel = res.ok ? "OK" : "FAILED";
        console.log(
          `Doctor [${statusLabel}] site=${res.site} marketplace=${res.marketplace} tag=${res.partnerTag} region=${res.region} (v${res.credentialVersion}) latency=${res.latencyMs}ms`
        );
        console.log(
          `  OAuth (${res.tokenEndpoint}): ${res.oauthOk ? "OK" : "FAILED"} | Catalog Probe: ${res.catalogOk ? "OK" : "FAILED"}`
        );
        if (res.sampleItemTitle) {
          console.log(`  Sample Item: ${res.sampleItemTitle}`);
        }
        if (res.error) {
          console.error(`  Error: ${res.error}`);
        }
      }
      if (!res.ok) {
        process.exitCode = 1;
      }
      return;
    }

    if (subcommand === "search") {
      const keywords = positionals.slice(1).join(" ").trim();
      const rawDelivery = (values.delivery ?? [])
        .flatMap((token) => token.split(","))
        .map((s) => s.trim())
        .filter(Boolean);

      const validated = parseOrThrow(SearchInputSchema, {
        site: values.site,
        marketplace: values.marketplace,
        partnerTag: values["partner-tag"],
        region: parsedRegion,
        keywords,
        searchIndex: values.index ?? "All",
        browseNodeId: values["browse-node"],
        brand: values.brand,
        merchant: values.merchant,
        itemCount: parseStrictIntFlag("count", values.count) ?? 10,
        itemPage: parseStrictIntFlag("page", values.page) ?? 1,
        sortBy: values.sort,
        minPrice: parseStrictIntFlag("min-price", values["min-price"]),
        maxPrice: parseStrictIntFlag("max-price", values["max-price"]),
        minReviewsRating: parseStrictIntFlag("min-rating", values["min-rating"]),
        minSavingPercent: parseStrictIntFlag("min-saving", values["min-saving"]),
        deliveryFlags: rawDelivery.length > 0 ? rawDelivery : undefined,
        condition: values.condition,
        refresh: values.refresh,
      });

      const res = await client.searchItems({
        target,
        keywords: validated.keywords,
        searchIndex: validated.searchIndex,
        browseNodeId: validated.browseNodeId,
        brand: validated.brand,
        merchant: validated.merchant,
        itemCount: validated.itemCount,
        itemPage: validated.itemPage,
        sortBy: validated.sortBy,
        minPrice: validated.minPrice,
        maxPrice: validated.maxPrice,
        minReviewsRating: validated.minReviewsRating,
        minSavingPercent: validated.minSavingPercent,
        deliveryFlags: validated.deliveryFlags,
        condition: validated.condition,
        refresh: validated.refresh,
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

      const validated = parseOrThrow(GetItemsInputSchema, {
        site: values.site,
        marketplace: values.marketplace,
        partnerTag: values["partner-tag"],
        region: parsedRegion,
        asins: rawAsins,
        condition: values.condition,
        refresh: values.refresh,
      });

      const res = await client.getItems({
        target,
        asins: validated.asins,
        condition: validated.condition,
        refresh: validated.refresh,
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
      if (!asin || positionals.length > 2) {
        throw new Error("Provide exactly one parent or child ASIN. Usage: amz variations B09B2SBHQK --site <alias>");
      }

      const validated = parseOrThrow(GetVariationsInputSchema, {
        site: values.site,
        marketplace: values.marketplace,
        partnerTag: values["partner-tag"],
        region: parsedRegion,
        asin,
        variationCount: parseStrictIntFlag("count", values.count) ?? 10,
        variationPage: parseStrictIntFlag("page", values.page) ?? 1,
        condition: values.condition,
        refresh: values.refresh,
      });

      const res = await client.getVariations({
        target,
        asin: validated.asin,
        variationCount: validated.variationCount,
        variationPage: validated.variationPage,
        condition: validated.condition,
        refresh: validated.refresh,
      });

      if (values.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        const spreadSuffix = res.priceSpreadSource === "page_items" ? " (page)" : "";
        console.log(
          `ASIN: ${res.asin} | Total Variations: ${res.variationCount} | Dimensions: ${res.variationDimensions.join(", ") || "N/A"} | Spread: ${res.lowestPriceDisplay ?? "?"} - ${res.highestPriceDisplay ?? "?"}${spreadSuffix}`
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

      const validated = parseOrThrow(GetBrowseNodesInputSchema, {
        site: values.site,
        marketplace: values.marketplace,
        partnerTag: values["partner-tag"],
        region: parsedRegion,
        browseNodeIds: ids,
        refresh: values.refresh,
      });

      const res = await client.getBrowseNodes({
        target,
        browseNodeIds: validated.browseNodeIds,
        refresh: validated.refresh,
      });

      if (values.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `Site: ${res.site} (${res.marketplace}) | Returned: ${res.returnedCount}/${res.requestedCount} | Cache Hits: ${res.cacheHits} | Live Batches: ${res.apiBatchesExecuted}`
        );
        for (const node of res.browseNodes) {
          const pathLabel = node.ancestorNames.length ? ` (${node.ancestorNames.join(" › ")})` : "";
          const childLabel = node.children.length ? ` [${node.children.length} children]` : "";
          console.log(`${node.id} | ${node.displayName ?? "(unnamed)"}${pathLabel}${childLabel}`);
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
      const asinFiles = values["asin-file"] ?? [];
      if (explicitAsins.length === 0 && scanPaths.length === 0 && asinFiles.length === 0) {
        throw new Error(
          "Provide --scan <path>, --asin-file <path>, and/or ASINs via --asins or positional arguments."
        );
      }

      const validated = parseOrThrow(AuditInputSchema, {
        site: values.site,
        marketplace: values.marketplace,
        partnerTag: values["partner-tag"],
        region: parsedRegion,
        asins: explicitAsins.length > 0 ? explicitAsins : undefined,
        scanPaths: scanPaths.length > 0 ? scanPaths : undefined,
        asinFiles: asinFiles.length > 0 ? asinFiles : undefined,
        allowPreorder: values["allow-preorder"],
        offline: false,
        failOnWarnings: values["fail-on-warnings"],
        includeHealthy: !values["issues-only"],
        maxOccurrencesPerAsin: parseStrictIntFlag("max-occurrences", values["max-occurrences"]) ?? 100,
        refresh: values.refresh,
      });

      const report = await runAsinAudit({
        client,
        target,
        explicitAsins: validated.asins,
        scanPaths: validated.scanPaths,
        asinFiles: validated.asinFiles,
        allowPreorder: validated.allowPreorder,
        offline: false,
        failOnWarnings: validated.failOnWarnings,
        includeHealthy: validated.includeHealthy,
        maxOccurrencesPerAsin: validated.maxOccurrencesPerAsin,
        refresh: validated.refresh,
      });

      printAuditReport(report, values.json);

      if (report.hasIssues && !values["no-fail"]) {
        process.exitCode = 2;
      }
    }
  } finally {
    store.close();
  }
}

function printAuditReport(
  report: Awaited<ReturnType<typeof runAsinAudit>>,
  asJson: boolean
): void {
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const modeSuffix = report.offline ? " [offline]" : "";
  const shortlinkSuffix =
    report.unverifiedShortLinkCount > 0
      ? ` | Shortlinks: ${report.unverifiedShortLinkCount}`
      : "";
  console.log(
    `Audit [${report.site} / ${report.marketplace}]${modeSuffix} -> Total: ${report.totalUniqueAsins} | Healthy: ${report.healthyCount} | OOS: ${report.outOfStockCount} | Dead: ${report.deadCount} | Unchecked: ${report.uncheckedCount} | Warnings: ${report.warningCount}${shortlinkSuffix} (API batches: ${report.apiBatchesExecuted}, cache hits: ${report.cacheHits})`
  );
  for (const entry of report.entries) {
    if (entry.status !== "HEALTHY" && entry.status !== "UNCHECKED") {
      const loc =
        entry.occurrences.length > 0
          ? ` @ ${entry.occurrences.map((o) => `${o.file}:${o.line}`).join(", ")}`
          : "";
      console.log(`[${entry.status}] ${entry.asin} — ${entry.reason}${loc}`);
    }
    for (const warn of entry.warnings) {
      const wLoc = warn.file ? ` @ ${warn.file}:${warn.line}` : "";
      console.log(`[WARN:${warn.code}] ${entry.asin} — ${warn.message}${wLoc}`);
    }
  }
  for (const link of report.unverifiedShortLinks) {
    console.log(`[SHORTLINK] ${link.url} @ ${link.file}:${link.line}`);
  }
}

runCli().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  if (process.argv.includes("--json") || process.argv.includes("-j")) {
    console.error(JSON.stringify({ error: message }));
  } else {
    console.error(`Error: ${message}`);
  }
  process.exit(1);
});
