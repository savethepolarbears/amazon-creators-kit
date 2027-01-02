import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import * as z from "zod/v4";
import { PROJECT_ROOT } from "../project-root.js";
import { type CreatorsRegion, RegionSchema } from "./schemas.js";

export type { CreatorsRegion };

export function resolveEnvFilePath(cwd: string = process.cwd()): string | null {
  const explicit = process.env.AMAZON_ENV_FILE?.trim();
  if (explicit) {
    const resolved = resolve(explicit);
    return existsSync(resolved) ? resolved : null;
  }

  const candidates = [
    resolve(cwd, ".env"),
    resolve(PROJECT_ROOT, ".env"),
    resolve(homedir(), ".config", "amazon-creators-kit", ".env"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const LOADED_ENV_PATH = resolveEnvFilePath();
if (LOADED_ENV_PATH) {
  process.loadEnvFile(LOADED_ENV_PATH);
}

export type CredentialVersion = "3.1" | "3.2" | "3.3";

export interface RegionAuthSpec {
  region: CreatorsRegion;
  version: CredentialVersion;
  tokenEndpoint: string;
}

// LwA v3.x token endpoints, selected by *credential version* (official docs:
// https://affiliate-program.amazon.com/creatorsapi/docs/en-us/get-started/using-curl).
// Credentials work globally across marketplaces; the endpoint only decides
// where the OAuth token is minted. You still need a Partner Tag for the
// target marketplace and Creators API access approved in that region.
export const REGION_AUTH_SPECS: Record<CreatorsRegion, RegionAuthSpec> = {
  NA: {
    region: "NA",
    version: "3.1",
    tokenEndpoint: "https://api.amazon.com/auth/o2/token",
  },
  EU: {
    region: "EU",
    version: "3.2",
    tokenEndpoint: "https://api.amazon.co.uk/auth/o2/token",
  },
  FE: {
    region: "FE",
    version: "3.3",
    tokenEndpoint: "https://api.amazon.co.jp/auth/o2/token",
  },
};

// Default credential region per marketplace domain. This is only the default
// for token-endpoint selection; a site entry may override it with
// `credentialRegion` (see .env.example).
export const MARKETPLACE_TO_REGION: Record<string, CreatorsRegion> = {
  // Americas (v3.1)
  "www.amazon.com": "NA",
  "www.amazon.ca": "NA",
  "www.amazon.com.mx": "NA",
  "www.amazon.com.br": "NA",
  // Europe, MEA & India (v3.2) — includes IE per official docs
  "www.amazon.co.uk": "EU",
  "www.amazon.de": "EU",
  "www.amazon.fr": "EU",
  "www.amazon.it": "EU",
  "www.amazon.es": "EU",
  "www.amazon.nl": "EU",
  "www.amazon.se": "EU",
  "www.amazon.pl": "EU",
  "www.amazon.ie": "EU",
  "www.amazon.com.be": "EU",
  "www.amazon.com.tr": "EU",
  "www.amazon.ae": "EU",
  "www.amazon.sa": "EU",
  "www.amazon.eg": "EU",
  "www.amazon.in": "EU",
  // Far East (v3.3)
  "www.amazon.co.jp": "FE",
  "www.amazon.com.au": "FE",
  "www.amazon.sg": "FE",
};

/**
 * Normalizes Amazon marketplace input such as "WWW.AMAZON.DE", "amazon.de",
 * or "https://amazon.co.uk/" to canonical "www.amazon.<tld>" form.
 */
export function normalizeMarketplace(raw: string): string {
  let clean = raw.trim().toLowerCase();
  clean = clean.replace(/^https?:\/\//, "").split(/[/?#]/)[0] ?? "";
  if (clean.startsWith("amazon.")) {
    clean = `www.${clean}`;
  }
  return clean;
}

const SiteEntrySchema = z.object({
  marketplace: z
    .string()
    .trim()
    .transform((m) => normalizeMarketplace(m))
    .refine((m) => m in MARKETPLACE_TO_REGION, "Unsupported Amazon marketplace domain"),
  partnerTag: z.string().trim().min(3, "Partner tag is required"),
  credentialRegion: RegionSchema.optional(),
});

const SitesMapSchema = z.record(z.string().min(1), SiteEntrySchema);

export interface SiteConfig {
  alias: string;
  marketplace: string;
  partnerTag: string;
  region: CreatorsRegion;
}

export interface ResolvedTargetSite extends SiteConfig {
  version: CredentialVersion;
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string;
  tpsLimit: number;
}

export interface TargetSiteOptions {
  site?: string;
  marketplace?: string;
  partnerTag?: string;
  region?: CreatorsRegion;
}

export function resolveStateDbPath(): string {
  const explicit = process.env.AMAZON_STATE_DB_PATH?.trim();
  if (explicit) return resolve(explicit);
  return resolve(homedir(), ".cache", "amazon-creators-kit", "state.sqlite");
}

export function resolveAuditRootDir(): string {
  const explicit = process.env.AMAZON_AUDIT_ROOT?.trim();
  return explicit ? resolve(explicit) : process.cwd();
}

export function loadConfiguredSites(): Map<string, SiteConfig> {
  const sites = new Map<string, SiteConfig>();

  const sitesFile = process.env.AMAZON_SITES_FILE?.trim();
  let rawJson: string | undefined;
  if (sitesFile) {
    const resolvedSitesFile = resolve(sitesFile);
    try {
      rawJson = readFileSync(resolvedSitesFile, "utf8");
    } catch (err) {
      throw new Error(
        `Failed to read AMAZON_SITES_FILE '${resolvedSitesFile}': ${err instanceof Error ? err.message : String(err)}`
      );
    }
  } else {
    rawJson = process.env.AMAZON_SITES_JSON?.trim();
  }

  if (rawJson) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawJson);
    } catch (err) {
      throw new Error(
        `Invalid JSON in AMAZON_SITES configuration: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const validated = SitesMapSchema.parse(parsedJson);
    for (const [alias, cfg] of Object.entries(validated)) {
      const region = cfg.credentialRegion ?? MARKETPLACE_TO_REGION[cfg.marketplace];
      if (!region) continue;
      sites.set(alias, {
        alias,
        marketplace: cfg.marketplace,
        partnerTag: cfg.partnerTag,
        region,
      });
    }
  }

  // Fallback single-site environment variables if provided
  const rawSingleMarketplace = process.env.AMAZON_MARKETPLACE?.trim();
  const singleTag = process.env.AMAZON_PARTNER_TAG?.trim();
  if (rawSingleMarketplace && singleTag && !sites.has("default")) {
    const singleMarketplace = normalizeMarketplace(rawSingleMarketplace);
    const rawSingleRegion = process.env.AMAZON_CREDENTIAL_REGION?.trim().toUpperCase();
    const region = rawSingleRegion
      ? RegionSchema.parse(rawSingleRegion)
      : MARKETPLACE_TO_REGION[singleMarketplace];
    if (!region || !(singleMarketplace in MARKETPLACE_TO_REGION)) {
      throw new Error(`Unsupported AMAZON_MARKETPLACE '${rawSingleMarketplace}'.`);
    }
    sites.set("default", {
      alias: "default",
      marketplace: singleMarketplace,
      partnerTag: singleTag,
      region,
    });
  }

  return sites;
}

function resolveRegionCredentials(region: CreatorsRegion): {
  clientId: string;
  clientSecret: string;
  tpsLimit: number;
} {
  // Note: `||` not `??` — an empty-string env var must fall through.
  // Supports Amazon Associates Central UI names (AMAZON_<REGION>_CREDENTIAL_ID/SECRET),
  // LwA OAuth names (AMAZON_LWA_<REGION>_CLIENT_ID/SECRET), and single-pair fallback
  // (AMAZON_CREDENTIAL_ID/SECRET). Application Name / Application ID are not required.
  const clientId =
    process.env[`AMAZON_${region}_CREDENTIAL_ID`]?.trim() ||
    process.env[`AMAZON_LWA_${region}_CLIENT_ID`]?.trim() ||
    process.env.AMAZON_CREDENTIAL_ID?.trim() ||
    "";
  const clientSecret =
    process.env[`AMAZON_${region}_CREDENTIAL_SECRET`]?.trim() ||
    process.env[`AMAZON_LWA_${region}_CLIENT_SECRET`]?.trim() ||
    process.env.AMAZON_CREDENTIAL_SECRET?.trim() ||
    "";

  if (!clientId || !clientSecret) {
    throw new Error(
      `Missing Creators API credentials for region ${region}. Set AMAZON_${region}_CREDENTIAL_ID & AMAZON_${region}_CREDENTIAL_SECRET (or AMAZON_LWA_${region}_CLIENT_ID & AMAZON_LWA_${region}_CLIENT_SECRET) in .env.`
    );
  }

  const rawTps = Number(process.env[`AMAZON_TPS_${region}`] ?? "1");
  const tpsLimit = Number.isFinite(rawTps) && rawTps > 0 && rawTps <= 10 ? rawTps : 1;

  return { clientId, clientSecret, tpsLimit };
}

/**
 * Resolves target site metadata (alias, marketplace, partnerTag, region) without
 * requiring LwA OAuth credentials—ideal for offline link/tag audits.
 */
export function resolveTargetSiteConfig(options: TargetSiteOptions): SiteConfig {
  const configured = loadConfiguredSites();
  const overrideMarketplace = options.marketplace?.trim()
    ? normalizeMarketplace(options.marketplace)
    : undefined;
  const overridePartnerTag = options.partnerTag?.trim() || undefined;

  if (overrideMarketplace && !(overrideMarketplace in MARKETPLACE_TO_REGION)) {
    throw new Error(`Unsupported Amazon marketplace '${options.marketplace}'.`);
  }

  if (overrideMarketplace && overridePartnerTag) {
    const region = options.region ?? MARKETPLACE_TO_REGION[overrideMarketplace];
    if (!region) {
      throw new Error(`Unsupported Amazon marketplace '${overrideMarketplace}'.`);
    }
    return {
      alias: options.site?.trim() || "custom",
      marketplace: overrideMarketplace,
      partnerTag: overridePartnerTag,
      region,
    };
  }

  const targetAlias =
    options.site?.trim() ||
    process.env.AMAZON_DEFAULT_SITE?.trim() ||
    (configured.size === 1 ? Array.from(configured.keys())[0] : undefined);

  if (!targetAlias) {
    if (overrideMarketplace || overridePartnerTag) {
      const missing = overrideMarketplace ? "--partner-tag (partnerTag)" : "--marketplace (marketplace)";
      throw new Error(
        `Partial override requires a base --site / AMAZON_DEFAULT_SITE or both marketplace and partnerTag (missing ${missing}).`
      );
    }
    throw new Error(
      "No target site specified. Pass --site (or site parameter), set AMAZON_DEFAULT_SITE, or pass both marketplace and partnerTag."
    );
  }

  const foundSite = configured.get(targetAlias);
  if (!foundSite) {
    const known = Array.from(configured.keys()).join(", ") || "none";
    throw new Error(`Unknown site alias '${targetAlias}'. Configured sites: ${known}.`);
  }

  const effectiveMarketplace = overrideMarketplace ?? foundSite.marketplace;
  const effectivePartnerTag = overridePartnerTag ?? foundSite.partnerTag;
  const effectiveRegion =
    options.region ??
    (overrideMarketplace ? MARKETPLACE_TO_REGION[overrideMarketplace] : undefined) ??
    foundSite.region;

  return {
    alias: foundSite.alias,
    marketplace: effectiveMarketplace,
    partnerTag: effectivePartnerTag,
    region: effectiveRegion,
  };
}

export function resolveTargetSite(options: TargetSiteOptions): ResolvedTargetSite {
  const baseSite = resolveTargetSiteConfig(options);
  const authSpec = REGION_AUTH_SPECS[baseSite.region];
  const creds = resolveRegionCredentials(baseSite.region);

  return {
    ...baseSite,
    version: authSpec.version,
    tokenEndpoint: authSpec.tokenEndpoint,
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    tpsLimit: creds.tpsLimit,
  };
}
