import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { ResolvedTargetSite } from "./config.js";
import type { AmazonCreatorsClient, NormalizedCatalogItem } from "./creators-client.js";
import { ASIN_REGEX } from "./creators-client.js";

const SCANNABLE_EXTENSIONS = new Set([
  ".md",
  ".mdx",
  ".html",
  ".htm",
  ".json",
  ".txt",
  ".tsx",
  ".ts",
  ".jsx",
  ".php",
]);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".turbo",
  "dist",
  "build",
  "coverage",
]);

const EXTRACTION_PATTERNS: ReadonlyArray<RegExp> = [
  /amazon\.[a-z.]{2,6}\/(?:[^\s"'<>]+\/)?(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/ASIN)\/([A-Z0-9]{10})\b/gi,
  /\b(?:data-asin|asin)\s*[:=]\s*["']([A-Z0-9]{10})["']/gi,
];

export interface AsinOccurrence {
  file: string;
  line: number;
}

export type AsinHealthStatus = "HEALTHY" | "OUT_OF_STOCK" | "DEAD_OR_INACCESSIBLE";

export interface AuditedAsinEntry {
  asin: string;
  status: AsinHealthStatus;
  reason: string;
  title: string | null;
  displayPrice: string | null;
  availabilityType: string | null;
  detailPageURL: string | null;
  occurrences: AsinOccurrence[];
}

export interface AuditReport {
  site: string;
  marketplace: string;
  partnerTag: string;
  totalUniqueAsins: number;
  healthyCount: number;
  outOfStockCount: number;
  deadCount: number;
  cacheHits: number;
  apiBatchesExecuted: number;
  hasIssues: boolean;
  entries: AuditedAsinEntry[];
}

function collectFilesRecursively(targetPath: string, bucket: string[]): void {
  const abs = resolve(targetPath);
  const st = statSync(abs);

  if (st.isFile()) {
    bucket.push(abs);
    return;
  }

  if (!st.isDirectory()) return;

  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const childPath = resolve(abs, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursively(childPath, bucket);
    } else if (entry.isFile() && SCANNABLE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      bucket.push(childPath);
    }
  }
}

export function extractAsinsFromPaths(paths: ReadonlyArray<string>): Map<string, AsinOccurrence[]> {
  const files: string[] = [];
  for (const p of paths) {
    collectFilesRecursively(p, files);
  }

  const occurrences = new Map<string, AsinOccurrence[]>();

  const recordHit = (rawAsin: string, file: string, line: number) => {
    const asin = rawAsin.toUpperCase();
    if (!ASIN_REGEX.test(asin)) return;
    const list = occurrences.get(asin) ?? [];
    if (!list.some((o) => o.file === file && o.line === line)) {
      list.push({ file, line });
    }
    occurrences.set(asin, list);
  };

  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const lines = content.split(/\r?\n/);
    const isPlainList = extname(file).toLowerCase() === ".txt";

    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx] ?? "";
      const lineNo = idx + 1;

      for (const regex of EXTRACTION_PATTERNS) {
        regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(lineText)) !== null) {
          if (match[1]) recordHit(match[1], file, lineNo);
        }
      }

      if (isPlainList) {
        for (const token of lineText.split(/[\s,;]+/)) {
          const clean = token.trim().toUpperCase();
          if (ASIN_REGEX.test(clean)) {
            recordHit(clean, file, lineNo);
          }
        }
      }
    }
  }

  return occurrences;
}

export async function runAsinAudit(params: {
  client: AmazonCreatorsClient;
  target: ResolvedTargetSite;
  explicitAsins?: ReadonlyArray<string>;
  scanPaths?: ReadonlyArray<string>;
  allowPreorder?: boolean;
  refresh?: boolean;
}): Promise<AuditReport> {
  const occurrenceMap = params.scanPaths?.length
    ? extractAsinsFromPaths(params.scanPaths)
    : new Map<string, AsinOccurrence[]>();

  for (const raw of params.explicitAsins ?? []) {
    const clean = raw.trim().toUpperCase();
    if (!clean) continue;
    if (!occurrenceMap.has(clean)) {
      occurrenceMap.set(clean, []);
    }
  }

  const allAsins = Array.from(occurrenceMap.keys());
  if (allAsins.length === 0) {
    return {
      site: params.target.alias,
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      totalUniqueAsins: 0,
      healthyCount: 0,
      outOfStockCount: 0,
      deadCount: 0,
      cacheHits: 0,
      apiBatchesExecuted: 0,
      hasIssues: false,
      entries: [],
    };
  }

  const batchResult = await params.client.getItems({
    target: params.target,
    asins: allAsins,
    refresh: params.refresh,
  });

  const itemByAsin = new Map<string, NormalizedCatalogItem>();
  for (const item of batchResult.items) {
    itemByAsin.set(item.asin, item);
  }

  const errorByAsin = new Map<string, string>();
  for (const err of batchResult.errors) {
    if (err.asin) {
      errorByAsin.set(err.asin, `${err.code}: ${err.message}`);
    }
  }

  let healthyCount = 0;
  let outOfStockCount = 0;
  let deadCount = 0;
  const entries: AuditedAsinEntry[] = [];

  for (const asin of allAsins) {
    const item = itemByAsin.get(asin);
    const occurrences = occurrenceMap.get(asin) ?? [];

    if (!item) {
      deadCount++;
      entries.push({
        asin,
        status: "DEAD_OR_INACCESSIBLE",
        reason: errorByAsin.get(asin) ?? "ASIN missing from Amazon Creators catalog response",
        title: null,
        displayPrice: null,
        availabilityType: null,
        detailPageURL: null,
        occurrences,
      });
      continue;
    }

    const availType = item.availability.type;
    const isPreorderOk = Boolean(params.allowPreorder && availType === "PREORDER");
    const hasPrice = item.price?.displayAmount !== null && item.price !== null;

    if ((item.availability.inStock || isPreorderOk) && hasPrice) {
      healthyCount++;
      entries.push({
        asin,
        status: "HEALTHY",
        reason: availType ?? "IN_STOCK",
        title: item.title,
        displayPrice: item.price?.displayAmount ?? null,
        availabilityType: availType,
        detailPageURL: item.detailPageURL,
        occurrences,
      });
    } else {
      outOfStockCount++;
      entries.push({
        asin,
        status: "OUT_OF_STOCK",
        reason: !hasPrice
          ? "No active Featured Offer / Buy Box price in offersV2"
          : `Availability reported as ${availType ?? "UNAVAILABLE"}`,
        title: item.title,
        displayPrice: item.price?.displayAmount ?? null,
        availabilityType: availType,
        detailPageURL: item.detailPageURL,
        occurrences,
      });
    }
  }

  // Sort broken items first for fast triage
  const severityRank: Record<AsinHealthStatus, number> = {
    DEAD_OR_INACCESSIBLE: 0,
    OUT_OF_STOCK: 1,
    HEALTHY: 2,
  };
  entries.sort((a, b) => severityRank[a.status] - severityRank[b.status]);

  return {
    site: params.target.alias,
    marketplace: params.target.marketplace,
    partnerTag: params.target.partnerTag,
    totalUniqueAsins: allAsins.length,
    healthyCount,
    outOfStockCount,
    deadCount,
    cacheHits: batchResult.cacheHits,
    apiBatchesExecuted: batchResult.apiBatchesExecuted,
    hasIssues: deadCount > 0 || outOfStockCount > 0,
    entries,
  };
}
