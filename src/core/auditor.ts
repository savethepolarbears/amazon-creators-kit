import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { normalizeMarketplace, type ResolvedTargetSite, type SiteConfig } from "./config.js";
import type { AmazonCreatorsClient, NormalizedCatalogItem } from "./creators-client.js";
import { ASIN_REGEX } from "./schemas.js";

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
  ".js",
  ".mjs",
  ".cjs",
  ".php",
  ".astro",
  ".svelte",
  ".vue",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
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

export const MAX_SCANNABLE_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_SCANNED_FILES = 10_000;
const MAX_REPORTED_SHORTLINKS = 100;

// Matches Amazon product URLs across all international domains (including legacy smile/mobile
// subdomains and /o/ASIN/ or /gp/offer-listing/ paths) and captures:
//   [1] domain (e.g. www.amazon.de, amazon.com, smile.amazon.com)
//   [2] 10-char ASIN
//   [3] optional suffix starting with its delimiter ('/', '?', or '#')
const AMAZON_URL_PATTERN =
  /\b((?:www\.|smile\.|m\.)?amazon\.[a-z.]{2,6})\/(?:[^\s"'<>?#]+\/)?(?:dp|gp\/product|gp\/aw\/d|gp\/offer-listing|exec\/obidos\/ASIN|o\/ASIN)\/([A-Z0-9]{10})([/?#][^\s"'<>)\]]*)?/gi;

// Matches Amazon affiliate shortlinks that cannot be statically resolved without HTTP redirects
const AMAZON_SHORTLINK_PATTERN = /\bhttps?:\/\/(?:amzn\.to|a\.co)\/[^\s"'<>)\]]+/gi;

// Matches HTML/JSX/JSON/PHP attributes including camelCase React/Gutenberg props like productAsin="B0..."
const ATTRIBUTE_ASIN_PATTERN =
  /(?:\bdata-asin|\basin|\b[a-z][a-z0-9_]*Asin)\s*[:=]\s*["']([A-Z0-9]{10})["']/gi;

// Strict pre-uppercase bare token shapes for explicit --asin-file lists:
// Standard Amazon ASINs start with uppercase 'B' and include at least one digit,
// or 10-character ISBN-10 (9 digits + digit or X).
const STRICT_BARE_ASIN_PATTERN = /^(?:B[0-9A-Z]{9}|\d{9}[\dX])$/;

export interface AsinOccurrence {
  file: string;
  line: number;
  urlMarketplace?: string | null;
  urlPartnerTag?: string | null;
}

export interface ShortLinkOccurrence {
  url: string;
  file: string;
  line: number;
}

export type AsinHealthStatus = "HEALTHY" | "OUT_OF_STOCK" | "DEAD_OR_INACCESSIBLE" | "UNCHECKED";

export type AuditWarningCode =
  | "WRONG_MARKETPLACE"
  | "MISSING_TAG"
  | "TAG_MISMATCH"
  | "NON_BUY_BOX_ONLY";

export interface AuditWarning {
  code: AuditWarningCode;
  message: string;
  file?: string;
  line?: number;
}

export interface AuditedAsinEntry {
  asin: string;
  status: AsinHealthStatus;
  reason: string;
  title: string | null;
  displayPrice: string | null;
  availabilityType: string | null;
  isBuyBoxWinner: boolean | null;
  detailPageURL: string | null;
  warnings: AuditWarning[];
  occurrences: AsinOccurrence[];
  totalOccurrences: number;
}

export interface AuditReport {
  site: string;
  marketplace: string;
  partnerTag: string;
  offline: boolean;
  totalUniqueAsins: number;
  healthyCount: number;
  outOfStockCount: number;
  deadCount: number;
  uncheckedCount: number;
  warningCount: number;
  unverifiedShortLinkCount: number;
  unverifiedShortLinks: ShortLinkOccurrence[];
  omittedHealthyCount: number;
  skippedLargeFiles: number;
  skippedSymlinks: number;
  cacheHits: number;
  apiBatchesExecuted: number;
  hasIssues: boolean;
  entries: AuditedAsinEntry[];
}

export interface ExtractAsinsOptions {
  /** Optional root directory jail. Any path resolving outside rootDir throws an error. */
  rootDir?: string;
  /** Maximum individual file size in bytes (defaults to 5 MiB). */
  maxFileBytes?: number;
  /** Maximum number of files to scan (defaults to 10,000). */
  maxFiles?: number;
}

export interface ExtractAsinsStats {
  occurrences: Map<string, AsinOccurrence[]>;
  shortLinks: ShortLinkOccurrence[];
  shortLinkCount: number;
  skippedLargeFiles: number;
  skippedSymlinks: number;
}

function isWithinDir(parentDir: string, childPath: string): boolean {
  const rel = relative(parentDir, childPath);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveWithinRoot(
  candidatePath: string,
  logicalRoot: string,
  realRoot: string
): string {
  const resolvedCandidate = isAbsolute(candidatePath)
    ? resolve(candidatePath)
    : resolve(logicalRoot, candidatePath);

  let lst;
  try {
    lst = lstatSync(resolvedCandidate);
  } catch (err) {
    if (!isWithinDir(logicalRoot, resolvedCandidate) && !isWithinDir(realRoot, resolvedCandidate)) {
      throw new Error(
        `Path '${candidatePath}' escapes allowed audit root '${realRoot}'. Set AMAZON_AUDIT_ROOT to allow scanning another directory.`
      );
    }
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new Error(`Audit path not found: '${candidatePath}'`);
    }
    throw err;
  }

  if (lst.isSymbolicLink()) {
    // Still verify the link entry itself resides inside the root before skipping
    if (!isWithinDir(logicalRoot, resolvedCandidate) && !isWithinDir(realRoot, resolvedCandidate)) {
      throw new Error(
        `Path '${candidatePath}' escapes allowed audit root '${realRoot}'. Set AMAZON_AUDIT_ROOT to allow scanning another directory.`
      );
    }
    return resolvedCandidate;
  }

  const realCandidate = realpathSync(resolvedCandidate);
  if (!isWithinDir(realRoot, realCandidate)) {
    throw new Error(
      `Path '${candidatePath}' escapes allowed audit root '${realRoot}'. Set AMAZON_AUDIT_ROOT to allow scanning another directory.`
    );
  }
  return realCandidate;
}

function collectFilesRecursively(
  targetPath: string,
  bucket: string[],
  state: {
    logicalRoot: string | null;
    realRoot: string | null;
    maxFileBytes: number;
    maxFiles: number;
    skippedLargeFiles: number;
    skippedSymlinks: number;
  }
): void {
  if (bucket.length >= state.maxFiles) return;

  const abs =
    state.logicalRoot && state.realRoot
      ? resolveWithinRoot(targetPath, state.logicalRoot, state.realRoot)
      : resolve(targetPath);

  let lst;
  try {
    lst = lstatSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`Audit path not found: '${targetPath}'`);
    }
    throw err;
  }

  if (lst.isSymbolicLink()) {
    state.skippedSymlinks++;
    return;
  }

  if (lst.isFile()) {
    if (lst.size > state.maxFileBytes) {
      state.skippedLargeFiles++;
      return;
    }
    bucket.push(abs);
    return;
  }

  if (!lst.isDirectory()) return;

  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (bucket.length >= state.maxFiles) break;
    if (IGNORED_DIRS.has(entry.name)) continue;
    if (entry.isSymbolicLink()) {
      state.skippedSymlinks++;
      continue;
    }
    const childPath = resolve(abs, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursively(childPath, bucket, state);
    } else if (entry.isFile() && SCANNABLE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      const childStat = lstatSync(childPath);
      if (childStat.size > state.maxFileBytes) {
        state.skippedLargeFiles++;
        continue;
      }
      bucket.push(childPath);
    }
  }
}

/**
 * Extracts `?tag=` strictly from a URL query string (never from `#fragments` or
 * `/path` segments), decoding HTML `&amp;` entity separators common in HTML/PHP/MDX.
 */
function extractTagFromUrlSuffix(suffix?: string): string | null {
  if (!suffix) return null;
  const decoded = suffix.replace(/&amp;/gi, "&");
  const hashIdx = decoded.indexOf("#");
  const beforeHash = hashIdx >= 0 ? decoded.slice(0, hashIdx) : decoded;
  const qIdx = beforeHash.indexOf("?");
  if (qIdx < 0) return null;

  const queryStr = beforeHash.slice(qIdx + 1).replace(/[.,;!?]+$/, "");
  const params = new URLSearchParams(queryStr);
  const tag = params.get("tag")?.trim();
  return tag || null;
}

function recordOccurrence(
  occurrences: Map<string, AsinOccurrence[]>,
  rawAsin: string,
  occ: AsinOccurrence
): void {
  const asin = rawAsin.toUpperCase();
  if (!ASIN_REGEX.test(asin)) return;
  const list = occurrences.get(asin) ?? [];
  const alreadyExists = list.some(
    (o) =>
      o.file === occ.file &&
      o.line === occ.line &&
      o.urlMarketplace === occ.urlMarketplace &&
      o.urlPartnerTag === occ.urlPartnerTag
  );
  if (!alreadyExists) {
    list.push(occ);
  }
  occurrences.set(asin, list);
}

/**
 * Scans files and directories for Amazon product URLs, shortlinks, and ASIN attributes.
 * Never treats bare prose words in `.txt` files as ASINs (use `extractAsinsFromListFiles`
 * for explicit plain-text ASIN lists).
 */
export function extractAsinsFromPathsWithStats(
  paths: ReadonlyArray<string>,
  options?: ExtractAsinsOptions
): ExtractAsinsStats {
  const logicalRoot = options?.rootDir ? resolve(options.rootDir) : null;
  const realRoot = logicalRoot ? realpathSync(logicalRoot) : null;
  const state = {
    logicalRoot,
    realRoot,
    maxFileBytes: options?.maxFileBytes ?? MAX_SCANNABLE_FILE_BYTES,
    maxFiles: options?.maxFiles ?? MAX_SCANNED_FILES,
    skippedLargeFiles: 0,
    skippedSymlinks: 0,
  };

  const files: string[] = [];
  for (const p of paths) {
    collectFilesRecursively(p, files, state);
  }

  const occurrences = new Map<string, AsinOccurrence[]>();
  const shortLinks: ShortLinkOccurrence[] = [];
  let shortLinkCount = 0;

  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const lines = content.split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx] ?? "";
      const lineNo = idx + 1;

      AMAZON_URL_PATTERN.lastIndex = 0;
      let urlMatch: RegExpExecArray | null;
      while ((urlMatch = AMAZON_URL_PATTERN.exec(lineText)) !== null) {
        const domain = urlMatch[1];
        const asin = urlMatch[2];
        const suffix = urlMatch[3];
        if (!asin) continue;
        recordOccurrence(occurrences, asin, {
          file,
          line: lineNo,
          urlMarketplace: domain ? normalizeMarketplace(domain) : null,
          urlPartnerTag: extractTagFromUrlSuffix(suffix),
        });
      }

      AMAZON_SHORTLINK_PATTERN.lastIndex = 0;
      let shortMatch: RegExpExecArray | null;
      while ((shortMatch = AMAZON_SHORTLINK_PATTERN.exec(lineText)) !== null) {
        const rawUrl = shortMatch[0].replace(/[.,;!?]+$/, "");
        shortLinkCount++;
        if (shortLinks.length < MAX_REPORTED_SHORTLINKS) {
          shortLinks.push({ url: rawUrl, file, line: lineNo });
        }
      }

      ATTRIBUTE_ASIN_PATTERN.lastIndex = 0;
      let attrMatch: RegExpExecArray | null;
      while ((attrMatch = ATTRIBUTE_ASIN_PATTERN.exec(lineText)) !== null) {
        if (attrMatch[1]) {
          recordOccurrence(occurrences, attrMatch[1], {
            file,
            line: lineNo,
          });
        }
      }
    }
  }

  return {
    occurrences,
    shortLinks,
    shortLinkCount,
    skippedLargeFiles: state.skippedLargeFiles,
    skippedSymlinks: state.skippedSymlinks,
  };
}

/**
 * Convenience wrapper returning only the ASIN -> occurrences map.
 */
export function extractAsinsFromPaths(
  paths: ReadonlyArray<string>,
  options?: ExtractAsinsOptions
): Map<string, AsinOccurrence[]> {
  return extractAsinsFromPathsWithStats(paths, options).occurrences;
}

/**
 * Parses explicit plain-text ASIN list files (`--asin-file`).
 * Requires strict pre-uppercase ASIN (`B...` with at least one digit) or ISBN-10 shapes,
 * ignoring `#` comment lines and prose tokens.
 */
export function extractAsinsFromListFiles(
  filePaths: ReadonlyArray<string>,
  options?: ExtractAsinsOptions
): Map<string, AsinOccurrence[]> {
  const logicalRoot = options?.rootDir ? resolve(options.rootDir) : null;
  const realRoot = logicalRoot ? realpathSync(logicalRoot) : null;
  const maxFileBytes = options?.maxFileBytes ?? MAX_SCANNABLE_FILE_BYTES;
  const occurrences = new Map<string, AsinOccurrence[]>();

  for (const p of filePaths) {
    const abs =
      logicalRoot && realRoot
        ? resolveWithinRoot(p, logicalRoot, realRoot)
        : resolve(p);
    let lst;
    try {
      lst = lstatSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Error(`ASIN list file not found: '${p}'`);
      }
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing to read symlinked ASIN list file '${p}'.`);
    }
    if (!lst.isFile()) {
      throw new Error(`ASIN list path '${p}' is not a regular file.`);
    }
    if (lst.size > maxFileBytes) {
      throw new Error(`ASIN list file '${p}' exceeds maximum allowed size (${maxFileBytes} bytes).`);
    }

    const lines = readFileSync(abs, "utf8").split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = (lines[idx] ?? "").replace(/#.*$/, "");
      const lineNo = idx + 1;
      for (const rawToken of lineText.split(/[\s,;]+/)) {
        const token = rawToken.trim();
        if (!token) continue;
        if (!STRICT_BARE_ASIN_PATTERN.test(token)) continue;
        if (token.startsWith("B") && !/\d/.test(token)) continue;
        recordOccurrence(occurrences, token, { file: abs, line: lineNo });
      }
    }
  }

  return occurrences;
}

export async function runAsinAudit(params: {
  client?: AmazonCreatorsClient;
  target: SiteConfig | ResolvedTargetSite;
  explicitAsins?: ReadonlyArray<string>;
  scanPaths?: ReadonlyArray<string>;
  asinFiles?: ReadonlyArray<string>;
  rootDir?: string;
  allowPreorder?: boolean;
  offline?: boolean;
  failOnWarnings?: boolean;
  includeHealthy?: boolean;
  maxOccurrencesPerAsin?: number;
  refresh?: boolean;
}): Promise<AuditReport> {
  const offline = Boolean(params.offline);
  const extractOpts: ExtractAsinsOptions | undefined = params.rootDir
    ? { rootDir: params.rootDir }
    : undefined;

  let skippedLargeFiles = 0;
  let skippedSymlinks = 0;
  let unverifiedShortLinkCount = 0;
  let unverifiedShortLinks: ShortLinkOccurrence[] = [];
  const occurrenceMap = new Map<string, AsinOccurrence[]>();

  if (params.scanPaths?.length) {
    const scanRes = extractAsinsFromPathsWithStats(params.scanPaths, extractOpts);
    skippedLargeFiles = scanRes.skippedLargeFiles;
    skippedSymlinks = scanRes.skippedSymlinks;
    unverifiedShortLinkCount = scanRes.shortLinkCount;
    unverifiedShortLinks = scanRes.shortLinks;
    for (const [asin, list] of scanRes.occurrences.entries()) {
      occurrenceMap.set(asin, [...list]);
    }
  }

  if (params.asinFiles?.length) {
    const listFileMap = extractAsinsFromListFiles(params.asinFiles, extractOpts);
    for (const [asin, list] of listFileMap.entries()) {
      for (const occ of list) {
        recordOccurrence(occurrenceMap, asin, occ);
      }
    }
  }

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
      offline,
      totalUniqueAsins: 0,
      healthyCount: 0,
      outOfStockCount: 0,
      deadCount: 0,
      uncheckedCount: 0,
      warningCount: 0,
      unverifiedShortLinkCount,
      unverifiedShortLinks,
      omittedHealthyCount: 0,
      skippedLargeFiles,
      skippedSymlinks,
      cacheHits: 0,
      apiBatchesExecuted: 0,
      hasIssues: false,
      entries: [],
    };
  }

  const itemByAsin = new Map<string, NormalizedCatalogItem>();
  const errorByAsin = new Map<string, string>();
  let cacheHits = 0;
  let apiBatchesExecuted = 0;

  if (!offline) {
    if (!params.client || !("clientId" in params.target)) {
      throw new Error("Live ASIN audit requires an authenticated AmazonCreatorsClient and resolved credentials.");
    }
    const batchResult = await params.client.getItems({
      target: params.target,
      asins: allAsins,
      refresh: params.refresh,
    });
    cacheHits = batchResult.cacheHits;
    apiBatchesExecuted = batchResult.apiBatchesExecuted;
    for (const item of batchResult.items) {
      itemByAsin.set(item.asin, item);
    }
    for (const err of batchResult.errors) {
      if (err.asin) {
        errorByAsin.set(err.asin, `${err.code}: ${err.message}`);
      }
    }
  }

  const includeHealthy = params.includeHealthy ?? true;
  const maxOccurrences = params.maxOccurrencesPerAsin ?? 100;

  let healthyCount = 0;
  let outOfStockCount = 0;
  let deadCount = 0;
  let uncheckedCount = 0;
  let warningCount = 0;
  let omittedHealthyCount = 0;
  const entries: AuditedAsinEntry[] = [];

  for (const asin of allAsins) {
    const allOccurrences = occurrenceMap.get(asin) ?? [];
    const trimmedOccurrences = allOccurrences.slice(0, maxOccurrences);
    const warnings: AuditWarning[] = [];

    for (const occ of allOccurrences) {
      if (occ.urlMarketplace && occ.urlMarketplace !== params.target.marketplace) {
        warnings.push({
          code: "WRONG_MARKETPLACE",
          message: `Link points to ${occ.urlMarketplace} instead of target marketplace ${params.target.marketplace}`,
          file: occ.file,
          line: occ.line,
        });
      }
      if (occ.urlMarketplace) {
        if (!occ.urlPartnerTag) {
          warnings.push({
            code: "MISSING_TAG",
            message: `Amazon link is missing ?tag=${params.target.partnerTag}`,
            file: occ.file,
            line: occ.line,
          });
        } else if (occ.urlPartnerTag !== params.target.partnerTag) {
          warnings.push({
            code: "TAG_MISMATCH",
            message: `Link uses tag '${occ.urlPartnerTag}' instead of target partnerTag '${params.target.partnerTag}'`,
            file: occ.file,
            line: occ.line,
          });
        }
      }
    }

    if (offline) {
      uncheckedCount++;
      warningCount += warnings.length;
      if (includeHealthy || warnings.length > 0) {
        entries.push({
          asin,
          status: "UNCHECKED",
          reason: "Offline link/tag check only (catalog lookup skipped)",
          title: null,
          displayPrice: null,
          availabilityType: null,
          isBuyBoxWinner: null,
          detailPageURL: null,
          warnings,
          occurrences: trimmedOccurrences,
          totalOccurrences: allOccurrences.length,
        });
      } else {
        omittedHealthyCount++;
      }
      continue;
    }

    const item = itemByAsin.get(asin);
    if (!item) {
      deadCount++;
      warningCount += warnings.length;
      entries.push({
        asin,
        status: "DEAD_OR_INACCESSIBLE",
        reason: errorByAsin.get(asin) ?? "ASIN missing from Amazon Creators catalog response",
        title: null,
        displayPrice: null,
        availabilityType: null,
        isBuyBoxWinner: null,
        detailPageURL: null,
        warnings,
        occurrences: trimmedOccurrences,
        totalOccurrences: allOccurrences.length,
      });
      continue;
    }

    const availType = item.availability.type;
    const isPreorderOk = Boolean(params.allowPreorder && availType === "PREORDER");
    const hasPrice = item.price?.displayAmount !== null && item.price !== null;

    if ((item.availability.inStock || isPreorderOk) && hasPrice) {
      if (!item.isBuyBoxWinner) {
        warnings.push({
          code: "NON_BUY_BOX_ONLY",
          message: "No Featured Offer (Buy Box) winner; only third-party non-featured offers returned",
        });
      }
      healthyCount++;
      warningCount += warnings.length;
      if (includeHealthy || warnings.length > 0) {
        entries.push({
          asin,
          status: "HEALTHY",
          reason: availType ?? "IN_STOCK",
          title: item.title,
          displayPrice: item.price?.displayAmount ?? null,
          availabilityType: availType,
          isBuyBoxWinner: item.isBuyBoxWinner,
          detailPageURL: item.detailPageURL,
          warnings,
          occurrences: trimmedOccurrences,
          totalOccurrences: allOccurrences.length,
        });
      } else {
        omittedHealthyCount++;
      }
    } else {
      outOfStockCount++;
      warningCount += warnings.length;
      entries.push({
        asin,
        status: "OUT_OF_STOCK",
        reason: !hasPrice
          ? "No active Featured Offer / Buy Box price in offersV2"
          : `Availability reported as ${availType ?? "UNAVAILABLE"}`,
        title: item.title,
        displayPrice: item.price?.displayAmount ?? null,
        availabilityType: availType,
        isBuyBoxWinner: item.isBuyBoxWinner,
        detailPageURL: item.detailPageURL,
        warnings,
        occurrences: trimmedOccurrences,
        totalOccurrences: allOccurrences.length,
      });
    }
  }

  // Sort broken items first for fast triage
  const severityRank: Record<AsinHealthStatus, number> = {
    DEAD_OR_INACCESSIBLE: 0,
    OUT_OF_STOCK: 1,
    UNCHECKED: 2,
    HEALTHY: 3,
  };
  entries.sort((a, b) => severityRank[a.status] - severityRank[b.status]);

  return {
    site: params.target.alias,
    marketplace: params.target.marketplace,
    partnerTag: params.target.partnerTag,
    offline,
    totalUniqueAsins: allAsins.length,
    healthyCount,
    outOfStockCount,
    deadCount,
    uncheckedCount,
    warningCount,
    unverifiedShortLinkCount,
    unverifiedShortLinks,
    omittedHealthyCount,
    skippedLargeFiles,
    skippedSymlinks,
    cacheHits,
    apiBatchesExecuted,
    hasIssues:
      deadCount > 0 || outOfStockCount > 0 || Boolean(params.failOnWarnings && warningCount > 0),
    entries,
  };
}
