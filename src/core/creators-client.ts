import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ResolvedTargetSite } from "./config.js";
import { ASIN_REGEX, BROWSE_NODE_ID_REGEX, type ItemCondition, type SearchSortBy } from "./schemas.js";
import { CACHE_TTL_MS, CreatorsSqliteStore, hashClientId } from "./sqlite-store.js";

export { ASIN_REGEX, BROWSE_NODE_ID_REGEX };

const CREATORS_API_BASE_URL = "https://creatorsapi.amazon/catalog/v1";
const LWA_SCOPE = "creatorsapi::default";
const HTTP_TIMEOUT_MS = 20_000;
const MAX_GET_ITEMS_BATCH = 10;
const MAX_BROWSE_NODES_BATCH = 10;
const MAX_RETRY_AFTER_MS = 30_000;

export const DEFAULT_ITEM_RESOURCES = [
  "images.primary.large",
  "itemInfo.title",
  "itemInfo.byLineInfo",
  "itemInfo.features",
  "itemInfo.externalIds",
  "offersV2.listings.price",
  "offersV2.listings.availability",
  "offersV2.listings.condition",
  "offersV2.listings.isBuyBoxWinner",
  "offersV2.listings.merchantInfo",
  "offersV2.listings.dealDetails",
  "parentASIN",
] as const;

// Note: Amazon returns `variationAttributes` on variation items by default;
// it is not a valid enum member in the Creators API `resources` array.
export const DEFAULT_VARIATION_RESOURCES = [
  ...DEFAULT_ITEM_RESOURCES,
  "variationSummary.price.lowestPrice",
  "variationSummary.price.highestPrice",
  "variationSummary.variationDimension",
] as const;

// Official Creators API GetBrowseNodes resources:
// https://affiliate-program.amazon.com/creatorsapi/docs/en-us/api-reference/operations/get-browse-nodes
export const DEFAULT_BROWSE_NODE_RESOURCES = [
  "browseNodes.ancestor",
  "browseNodes.children",
] as const;

export interface NormalizedDealDetails {
  accessType: string | null;
  badge: string | null;
  percentClaimed: number | null;
  startTime: string | null;
  endTime: string | null;
  earlyAccessDurationInMilliseconds: number | null;
}

export interface NormalizedCatalogItem {
  asin: string;
  parentAsin: string | null;
  title: string | null;
  brand: string | null;
  features: string[];
  eans: string[];
  upcs: string[];
  imageUrl: string | null;
  detailPageURL: string;
  linkRel: "nofollow sponsored noopener";
  marketplace: string;
  partnerTag: string;
  price: {
    amount: number | null;
    currency: string | null;
    displayAmount: string | null;
    savingsPercentage: number | null;
    savingsDisplayAmount: string | null;
    savingBasisDisplayAmount: string | null;
    savingBasisType: string | null;
  } | null;
  deal: NormalizedDealDetails | null;
  availability: {
    type: string | null;
    message: string | null;
    inStock: boolean;
  };
  merchantName: string | null;
  isBuyBoxWinner: boolean;
  condition: string | null;
  variationAttributes: Array<{ name: string; value: string }>;
  fetchedAtUtc: string;
  cacheExpiresAtUtc: string;
  priceTimestampLabel: string;
  associatesDisclaimer: string;
  fromCache: boolean;
}

export interface ApiItemError {
  code: string;
  message: string;
  asin: string | null;
}

export interface GetItemsBatchResult {
  site: string;
  marketplace: string;
  partnerTag: string;
  requestedCount: number;
  returnedCount: number;
  cacheHits: number;
  apiBatchesExecuted: number;
  items: NormalizedCatalogItem[];
  errors: ApiItemError[];
}

export interface SearchItemsResult {
  site: string;
  marketplace: string;
  partnerTag: string;
  totalResultCount: number;
  searchUrl: string | null;
  fromCache: boolean;
  items: NormalizedCatalogItem[];
}

export interface VariationDimensionDetail {
  name: string;
  displayName: string;
  values: string[];
}

export interface GetVariationsResult {
  site: string;
  marketplace: string;
  partnerTag: string;
  asin: string;
  variationCount: number;
  pageCount: number;
  variationDimensions: string[];
  variationDimensionDetails: VariationDimensionDetail[];
  lowestPriceDisplay: string | null;
  highestPriceDisplay: string | null;
  fromCache: boolean;
  items: NormalizedCatalogItem[];
}

export interface NormalizedBrowseNodeChild {
  id: string;
  displayName: string | null;
  contextFreeName: string | null;
}

export interface NormalizedBrowseNode {
  id: string;
  displayName: string | null;
  contextFreeName: string | null;
  isRoot: boolean;
  salesRank: number | null;
  ancestorIds: string[];
  ancestorNames: string[];
  children: NormalizedBrowseNodeChild[];
}

export interface GetBrowseNodesResult {
  site: string;
  marketplace: string;
  partnerTag: string;
  requestedCount: number;
  returnedCount: number;
  cacheHits: number;
  apiBatchesExecuted: number;
  fromCache: boolean;
  browseNodes: NormalizedBrowseNode[];
  errors: ApiItemError[];
}

export interface DoctorCheckResult {
  ok: boolean;
  site: string;
  marketplace: string;
  partnerTag: string;
  region: string;
  credentialVersion: string;
  tokenEndpoint: string;
  oauthOk: boolean;
  catalogOk: boolean;
  sampleItemTitle: string | null;
  latencyMs: number;
  error: string | null;
}

interface RawMoney {
  amount?: number;
  currency?: string;
  displayAmount?: string;
}

interface RawDealDetails {
  accessType?: string;
  badge?: string;
  earlyAccessDurationInMilliseconds?: number;
  endTime?: string;
  percentClaimed?: number | string;
  startTime?: string;
}

interface RawOfferListingV2 {
  isBuyBoxWinner?: boolean;
  condition?: { value?: string };
  merchantInfo?: { name?: string };
  availability?: {
    type?: string;
    message?: string;
  };
  dealDetails?: RawDealDetails;
  price?: {
    money?: RawMoney;
    savings?: {
      money?: RawMoney;
      percentage?: number;
    };
    savingBasis?: {
      money?: RawMoney;
      savingBasisType?: string;
    };
  };
}

interface RawCatalogItem {
  asin?: string;
  parentASIN?: string;
  detailPageURL?: string;
  images?: {
    primary?: {
      large?: { url?: string };
      medium?: { url?: string };
    };
  };
  itemInfo?: {
    title?: { displayValue?: string };
    byLineInfo?: {
      brand?: { displayValue?: string };
      manufacturer?: { displayValue?: string };
    };
    features?: { displayValues?: string[] };
    externalIds?: {
      eans?: { displayValues?: string[] };
      upcs?: { displayValues?: string[] };
    };
  };
  offersV2?: {
    listings?: RawOfferListingV2[];
  };
  variationAttributes?: Array<{ name?: string; value?: string }>;
}

interface RawBrowseNodeChild {
  id?: string;
  displayName?: string;
  contextFreeName?: string;
}

interface RawBrowseNode {
  id?: string;
  displayName?: string;
  contextFreeName?: string;
  isRoot?: boolean;
  salesRank?: number;
  ancestor?: RawBrowseNode;
  children?: RawBrowseNodeChild[];
}

interface RawApiError {
  code?: string;
  message?: string;
}

interface RawErrorPayload {
  type?: string;
  code?: string;
  message?: string;
  retryAfterSeconds?: number;
  errors?: RawApiError[];
}

export class CreatorsApiError extends Error {
  readonly status: number;
  readonly operation: string;
  readonly errorType: string | null;
  readonly errors: RawApiError[];
  readonly retryAfterSeconds: number | null;

  constructor(params: {
    operation: string;
    status: number;
    message: string;
    errorType?: string | null;
    errors?: RawApiError[];
    retryAfterSeconds?: number | null;
  }) {
    super(params.message);
    this.name = "CreatorsApiError";
    this.operation = params.operation;
    this.status = params.status;
    this.errorType = params.errorType ?? null;
    this.errors = params.errors ?? [];
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
  }

  get isNotFound(): boolean {
    if (this.status === 404) return true;
    if (this.errorType === "ResourceNotFoundException" || this.errorType === "NoResults") {
      return true;
    }
    return this.errors.some(
      (e) => e.code === "NoResults" || e.code === "ResourceNotFoundException"
    );
  }
}

export interface AmazonCreatorsClientOptions {
  /** Multiplier for retry sleep durations (defaults to 1; set to 0 in unit tests). */
  retryDelayMultiplier?: number;
}

function formatUtcTimestampLabel(epochMs: number): string {
  const d = new Date(epochMs);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = String(d.getUTCDate()).padStart(2, "0");
  const mon = months[d.getUTCMonth()] ?? "Jan";
  const year = d.getUTCFullYear();
  const hrs = String(d.getUTCHours()).padStart(2, "0");
  const mins = String(d.getUTCMinutes()).padStart(2, "0");
  return `Amazon price as of ${day} ${mon} ${year}, ${hrs}:${mins} UTC`;
}

function buildAssociatesDisclaimer(marketplace: string): string {
  return (
    `Product prices and availability are accurate as of the date/time indicated and are subject to change. ` +
    `Any price and availability information displayed on ${marketplace} at the time of purchase will apply to the purchase of this product.`
  );
}

function normalizeDealDetails(raw?: RawDealDetails): NormalizedDealDetails | null {
  if (!raw) return null;
  const pctRaw = raw.percentClaimed;
  const parsedPct =
    typeof pctRaw === "number"
      ? pctRaw
      : typeof pctRaw === "string" && pctRaw.trim() !== "" && Number.isFinite(Number(pctRaw))
        ? Number(pctRaw)
        : null;

  return {
    accessType: raw.accessType ?? null,
    badge: raw.badge ?? null,
    percentClaimed: parsedPct,
    startTime: raw.startTime ?? null,
    endTime: raw.endTime ?? null,
    earlyAccessDurationInMilliseconds:
      typeof raw.earlyAccessDurationInMilliseconds === "number"
        ? raw.earlyAccessDurationInMilliseconds
        : null,
  };
}

function normalizeCatalogItem(
  raw: RawCatalogItem,
  target: ResolvedTargetSite,
  fetchedAtMs: number,
  fromCache: boolean
): NormalizedCatalogItem {
  // Always coerce ASIN to string to protect 10-digit book ISBNs
  const asin = String(raw.asin ?? "").trim().toUpperCase();
  const listings = raw.offersV2?.listings ?? [];
  const primaryListing =
    listings.find((l) => l.isBuyBoxWinner === true) ??
    listings.find((l) => l.condition?.value?.toLowerCase() === "new") ??
    listings[0];

  const money = primaryListing?.price?.money;
  const savings = primaryListing?.price?.savings;
  const savingBasis = primaryListing?.price?.savingBasis;
  const availType = primaryListing?.availability?.type ?? null;
  const inStock = availType === "IN_STOCK" || availType === "IN_STOCK_SCARCE";

  // Preserve Amazon's attributed detailPageURL untouched whenever returned
  const detailPageURL =
    raw.detailPageURL ?? `https://${target.marketplace}/dp/${asin}?tag=${encodeURIComponent(target.partnerTag)}`;

  return {
    asin,
    parentAsin: raw.parentASIN ? String(raw.parentASIN) : null,
    title: raw.itemInfo?.title?.displayValue ?? null,
    brand:
      raw.itemInfo?.byLineInfo?.brand?.displayValue ??
      raw.itemInfo?.byLineInfo?.manufacturer?.displayValue ??
      null,
    features: raw.itemInfo?.features?.displayValues ?? [],
    eans: raw.itemInfo?.externalIds?.eans?.displayValues ?? [],
    upcs: raw.itemInfo?.externalIds?.upcs?.displayValues ?? [],
    imageUrl:
      raw.images?.primary?.large?.url ?? raw.images?.primary?.medium?.url ?? null,
    detailPageURL,
    linkRel: "nofollow sponsored noopener",
    marketplace: target.marketplace,
    partnerTag: target.partnerTag,
    price: money
      ? {
          amount: typeof money.amount === "number" ? money.amount : null,
          currency: money.currency ?? null,
          displayAmount: money.displayAmount ?? null,
          savingsPercentage:
            typeof savings?.percentage === "number" ? savings.percentage : null,
          savingsDisplayAmount: savings?.money?.displayAmount ?? null,
          savingBasisDisplayAmount: savingBasis?.money?.displayAmount ?? null,
          savingBasisType: savingBasis?.savingBasisType ?? null,
        }
      : null,
    deal: normalizeDealDetails(primaryListing?.dealDetails),
    availability: {
      type: availType,
      message: primaryListing?.availability?.message ?? null,
      inStock,
    },
    merchantName: primaryListing?.merchantInfo?.name ?? null,
    isBuyBoxWinner: primaryListing?.isBuyBoxWinner === true,
    condition: primaryListing?.condition?.value ?? null,
    variationAttributes: (raw.variationAttributes ?? [])
      .filter((attr): attr is { name: string; value: string } =>
        Boolean(attr.name && attr.value)
      )
      .map((attr) => ({ name: attr.name, value: attr.value })),
    fetchedAtUtc: new Date(fetchedAtMs).toISOString(),
    cacheExpiresAtUtc: new Date(fetchedAtMs + CACHE_TTL_MS).toISOString(),
    priceTimestampLabel: formatUtcTimestampLabel(fetchedAtMs),
    associatesDisclaimer: buildAssociatesDisclaimer(target.marketplace),
    fromCache,
  };
}

function unwindAncestors(start?: RawBrowseNode): { ids: string[]; names: string[] } {
  const ids: string[] = [];
  const names: string[] = [];
  const seen = new Set<string>();
  let cur = start;
  while (cur && cur.id && !seen.has(String(cur.id))) {
    const id = String(cur.id);
    seen.add(id);
    ids.push(id);
    if (cur.displayName) names.push(cur.displayName);
    cur = cur.ancestor;
  }
  return { ids, names };
}

function normalizeBrowseNode(raw: RawBrowseNode): NormalizedBrowseNode {
  const { ids: ancestorIds, names: ancestorNames } = unwindAncestors(raw.ancestor);
  const children: NormalizedBrowseNodeChild[] = (raw.children ?? [])
    .filter((child) => Boolean(child.id))
    .map((child) => ({
      id: String(child.id),
      displayName: child.displayName ?? null,
      contextFreeName: child.contextFreeName ?? null,
    }));

  return {
    id: String(raw.id ?? ""),
    displayName: raw.displayName ?? null,
    contextFreeName: raw.contextFreeName ?? null,
    isRoot: raw.isRoot === true,
    salesRank: typeof raw.salesRank === "number" ? raw.salesRank : null,
    ancestorIds,
    ancestorNames,
    children,
  };
}

function extractAsinFromErrorMessage(
  message: string,
  candidates?: ReadonlyArray<string>
): string | null {
  if (candidates && candidates.length > 0) {
    const upper = message.toUpperCase();
    const direct = candidates.find((candidate) => upper.includes(candidate));
    if (direct) return direct;
  }
  const match = /\b([A-Z0-9]{10})\b/.exec(message);
  return match?.[1] ?? null;
}

function parseRetryAfterMs(
  retryAfterHeader: string | null,
  bodyRetryAfterSeconds?: number
): number | null {
  if (typeof bodyRetryAfterSeconds === "number" && Number.isFinite(bodyRetryAfterSeconds) && bodyRetryAfterSeconds > 0) {
    return Math.min(Math.max(500, Math.ceil(bodyRetryAfterSeconds * 1000)), MAX_RETRY_AFTER_MS);
  }
  if (!retryAfterHeader) return null;
  const trimmed = retryAfterHeader.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(Math.max(500, Math.ceil(sec * 1000)), MAX_RETRY_AFTER_MS);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) {
      return Math.min(Math.max(500, delta), MAX_RETRY_AFTER_MS);
    }
  }
  return null;
}

function isRetryableNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "AbortError" ||
    err.name === "TimeoutError" ||
    err.name === "TypeError"
  );
}

export class AmazonCreatorsClient {
  private readonly retryDelayMultiplier: number;

  constructor(
    private readonly store: CreatorsSqliteStore,
    private readonly fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
    options?: AmazonCreatorsClientOptions
  ) {
    this.retryDelayMultiplier = options?.retryDelayMultiplier ?? 1;
  }

  private itemCacheKey(
    marketplace: string,
    partnerTag: string,
    condition: ItemCondition,
    asin: string
  ): string {
    return `item:${marketplace}:${partnerTag}:${condition}:${asin}`;
  }

  private browseNodeCacheKey(marketplace: string, partnerTag: string, nodeId: string): string {
    return `browseNode:${marketplace}:${partnerTag}:${nodeId}`;
  }

  private queryCacheKey(
    operation: string,
    target: ResolvedTargetSite,
    payload: Record<string, unknown>
  ): string {
    const digest = createHash("sha256")
      .update(JSON.stringify({ marketplace: target.marketplace, partnerTag: target.partnerTag, payload }))
      .digest("hex")
      .slice(0, 24);
    return `${operation}:${target.marketplace}:${target.partnerTag}:${digest}`;
  }

  private async sleepBackoff(ms: number): Promise<void> {
    const scaled = Math.floor(ms * this.retryDelayMultiplier);
    if (scaled > 0) {
      await delay(scaled);
    }
  }

  async getAccessToken(target: ResolvedTargetSite, forceRefresh = false): Promise<string> {
    if (!forceRefresh) {
      const cached = this.store.getValidToken(target.region, target.clientId);
      if (cached) return cached;
    }

    const response = await this.fetchFn(target.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: target.clientId,
        client_secret: target.clientSecret,
        scope: LWA_SCOPE,
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(
        `LwA v${target.version} (${target.region}) OAuth token error HTTP ${response.status}: ${errText || response.statusText}`
      );
    }

    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };

    if (!data.access_token) {
      throw new Error(`LwA v${target.version} token endpoint omitted access_token.`);
    }

    this.store.saveToken(
      target.region,
      target.clientId,
      data.access_token,
      typeof data.expires_in === "number" ? data.expires_in : 3600
    );

    return data.access_token;
  }

  private async postCatalogOperation<TResponse>(
    operation: "getItems" | "searchItems" | "getVariations" | "getBrowseNodes",
    target: ResolvedTargetSite,
    body: Record<string, unknown>
  ): Promise<TResponse> {
    // Rate limits apply per Associates credential & marketplace, NOT per tracking partnerTag.
    const bucketKey = `${hashClientId(target.clientId)}:${target.marketplace}`;
    let refreshedAfter401 = false;
    const maxAttempts = 3;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await this.store.acquireRateLimitSlot(bucketKey, target.tpsLimit);
      const token = await this.getAccessToken(target, refreshedAfter401);

      let response: Response;
      try {
        response = await this.fetchFn(`${CREATORS_API_BASE_URL}/${operation}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "x-marketplace": target.marketplace,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
      } catch (err) {
        if (isRetryableNetworkError(err) && attempt < maxAttempts - 1) {
          const backoffMs = 1000 * (attempt + 1) + Math.floor(Math.random() * 300);
          await this.sleepBackoff(backoffMs);
          continue;
        }
        throw err;
      }

      if (response.status === 401 && !refreshedAfter401) {
        this.store.invalidateToken(target.region, target.clientId);
        refreshedAfter401 = true;
        continue;
      }

      const rawText = await response.text();
      let parsed: unknown;
      let jsonValid = true;
      try {
        parsed = rawText ? JSON.parse(rawText) : {};
      } catch {
        jsonValid = false;
      }

      if (response.status === 429 && attempt < maxAttempts - 1) {
        const errPayload = jsonValid ? (parsed as RawErrorPayload) : undefined;
        const serverDelayMs = parseRetryAfterMs(
          response.headers.get("retry-after"),
          errPayload?.retryAfterSeconds
        );
        const jitterMs = Math.floor(Math.random() * 400);
        const backoffMs = (serverDelayMs ?? 2000 * (attempt + 1)) + jitterMs;
        this.store.penalizeRateLimit(bucketKey, Math.floor(backoffMs * this.retryDelayMultiplier));
        await this.sleepBackoff(backoffMs);
        continue;
      }

      if (response.status >= 500 && response.status <= 504 && attempt < maxAttempts - 1) {
        const backoffMs = 1000 * (attempt + 1) + Math.floor(Math.random() * 400);
        await this.sleepBackoff(backoffMs);
        continue;
      }

      if (!jsonValid) {
        throw new CreatorsApiError({
          operation,
          status: response.status,
          message: `Creators API ${operation} HTTP ${response.status}: Non-JSON response (${response.statusText})`,
        });
      }

      if (!response.ok) {
        const errPayload = parsed as RawErrorPayload;
        const errorType = errPayload.type ?? errPayload.code ?? null;
        const detail =
          errPayload.errors?.map((e) => `${e.code ?? "Error"}: ${e.message ?? ""}`).join("; ") ||
          errPayload.message ||
          errorType ||
          response.statusText;
        throw new CreatorsApiError({
          operation,
          status: response.status,
          errorType,
          errors: errPayload.errors ?? [],
          retryAfterSeconds:
            typeof errPayload.retryAfterSeconds === "number"
              ? errPayload.retryAfterSeconds
              : null,
          message: `Creators API ${operation} HTTP ${response.status}: ${detail}`,
        });
      }

      return parsed as TResponse;
    }

    throw new CreatorsApiError({
      operation,
      status: 503,
      message: `Creators API ${operation} exhausted retry budget.`,
    });
  }

  /**
   * Fetches arbitrary lists of ASINs by consulting the 23-hour SQLite cache first
   * and auto-chunking uncached ASINs into groups of 10 per GetItems transaction.
   */
  async getItems(params: {
    target: ResolvedTargetSite;
    asins: ReadonlyArray<string>;
    condition?: ItemCondition;
    refresh?: boolean;
  }): Promise<GetItemsBatchResult> {
    const effectiveCondition: ItemCondition = params.condition ?? "Any";
    const uniqueAsins: string[] = [];
    const seen = new Set<string>();
    const errors: ApiItemError[] = [];

    for (const raw of params.asins) {
      const normalized = String(raw).trim().toUpperCase();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);

      if (!ASIN_REGEX.test(normalized)) {
        errors.push({
          code: "InvalidAsinFormat",
          message: `'${raw}' is not a valid 10-character alphanumeric ASIN.`,
          asin: normalized,
        });
        continue;
      }
      uniqueAsins.push(normalized);
    }

    const resolvedByAsin = new Map<string, NormalizedCatalogItem>();
    const uncachedAsins: string[] = [];
    let cacheHits = 0;

    for (const asin of uniqueAsins) {
      if (!params.refresh) {
        const cached = this.store.getCached<RawCatalogItem>(
          this.itemCacheKey(
            params.target.marketplace,
            params.target.partnerTag,
            effectiveCondition,
            asin
          )
        );
        if (cached) {
          resolvedByAsin.set(
            asin,
            normalizeCatalogItem(cached.payload, params.target, cached.fetchedAtMs, true)
          );
          cacheHits++;
          continue;
        }
      }
      uncachedAsins.push(asin);
    }

    let apiBatchesExecuted = 0;

    for (let i = 0; i < uncachedAsins.length; i += MAX_GET_ITEMS_BATCH) {
      const chunk = uncachedAsins.slice(i, i + MAX_GET_ITEMS_BATCH);
      const body: Record<string, unknown> = {
        itemIds: chunk,
        itemIdType: "ASIN",
        marketplace: params.target.marketplace,
        partnerTag: params.target.partnerTag,
        resources: [...DEFAULT_ITEM_RESOURCES],
      };
      if (params.condition) body.condition = params.condition;

      let response: {
        itemsResult?: { items?: RawCatalogItem[] };
        errors?: RawApiError[];
      };

      try {
        response = await this.postCatalogOperation("getItems", params.target, body);
      } catch (err) {
        // Official Creators API behavior: if ALL ASINs in a GetItems batch are invalid/missing,
        // Amazon returns HTTP 404 ResourceNotFoundException with no partial itemsResult.
        if (err instanceof CreatorsApiError && err.isNotFound) {
          apiBatchesExecuted++;
          for (const missingAsin of chunk) {
            errors.push({
              code: err.errorType ?? "ResourceNotFoundException",
              message: err.message,
              asin: missingAsin,
            });
          }
          continue;
        }
        throw err;
      }

      apiBatchesExecuted++;
      const fetchedAtMs = Date.now();
      const returnedAsinsInChunk = new Set<string>();

      for (const rawItem of response.itemsResult?.items ?? []) {
        if (!rawItem.asin) continue;
        const itemAsin = String(rawItem.asin).toUpperCase();
        returnedAsinsInChunk.add(itemAsin);

        this.store.setCached({
          cacheKey: this.itemCacheKey(
            params.target.marketplace,
            params.target.partnerTag,
            effectiveCondition,
            itemAsin
          ),
          operation: "getItems",
          marketplace: params.target.marketplace,
          partnerTag: params.target.partnerTag,
          asin: itemAsin,
          payload: rawItem,
          fetchedAtMs,
        });

        resolvedByAsin.set(
          itemAsin,
          normalizeCatalogItem(rawItem, params.target, fetchedAtMs, false)
        );
      }

      const recordedErrorAsins = new Set<string>();
      for (const apiErr of response.errors ?? []) {
        const msg = apiErr.message ?? "Unknown Amazon item error";
        const matchedAsin = extractAsinFromErrorMessage(msg, chunk);
        if (matchedAsin) recordedErrorAsins.add(matchedAsin);
        errors.push({
          code: apiErr.code ?? "ItemError",
          message: msg,
          asin: matchedAsin,
        });
      }

      for (const expectedAsin of chunk) {
        if (!returnedAsinsInChunk.has(expectedAsin) && !recordedErrorAsins.has(expectedAsin)) {
          errors.push({
            code: "ItemOmittedFromResponse",
            message: `ASIN ${expectedAsin} was omitted from itemsResult.items by Creators API.`,
            asin: expectedAsin,
          });
        }
      }
    }

    const orderedItems = uniqueAsins
      .map((asin) => resolvedByAsin.get(asin))
      .filter((item): item is NormalizedCatalogItem => item !== undefined);

    return {
      site: params.target.alias,
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      requestedCount: uniqueAsins.length,
      returnedCount: orderedItems.length,
      cacheHits,
      apiBatchesExecuted,
      items: orderedItems,
      errors,
    };
  }

  async searchItems(params: {
    target: ResolvedTargetSite;
    keywords: string;
    searchIndex?: string;
    itemCount?: number;
    itemPage?: number;
    sortBy?: SearchSortBy;
    minPrice?: number;
    maxPrice?: number;
    condition?: ItemCondition;
    refresh?: boolean;
  }): Promise<SearchItemsResult> {
    if (
      params.minPrice !== undefined &&
      params.maxPrice !== undefined &&
      params.minPrice > params.maxPrice
    ) {
      throw new Error("minPrice must be less than or equal to maxPrice.");
    }

    const body: Record<string, unknown> = {
      keywords: params.keywords.trim(),
      searchIndex: params.searchIndex ?? "All",
      itemCount: params.itemCount ?? 10,
      itemPage: params.itemPage ?? 1,
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      resources: [...DEFAULT_ITEM_RESOURCES],
    };
    if (params.sortBy) body.sortBy = params.sortBy;
    if (params.minPrice !== undefined) body.minPrice = params.minPrice;
    if (params.maxPrice !== undefined) body.maxPrice = params.maxPrice;
    if (params.condition) body.condition = params.condition;

    const queryKey = this.queryCacheKey("searchItems", params.target, body);

    interface RawSearchEnvelope {
      searchResult?: {
        totalResultCount?: number;
        searchURL?: string;
        items?: RawCatalogItem[];
      };
    }

    if (!params.refresh) {
      const cached = this.store.getCached<RawSearchEnvelope>(queryKey);
      if (cached) {
        const sr = cached.payload.searchResult;
        return {
          site: params.target.alias,
          marketplace: params.target.marketplace,
          partnerTag: params.target.partnerTag,
          totalResultCount: sr?.totalResultCount ?? 0,
          searchUrl: sr?.searchURL ?? null,
          fromCache: true,
          items: (sr?.items ?? []).map((item) =>
            normalizeCatalogItem(item, params.target, cached.fetchedAtMs, true)
          ),
        };
      }
    }

    let response: RawSearchEnvelope;
    try {
      response = await this.postCatalogOperation<RawSearchEnvelope>(
        "searchItems",
        params.target,
        body
      );
    } catch (err) {
      if (err instanceof CreatorsApiError && err.isNotFound) {
        response = { searchResult: { totalResultCount: 0, items: [] } };
      } else {
        throw err;
      }
    }
    const fetchedAtMs = Date.now();

    this.store.setCached({
      cacheKey: queryKey,
      operation: "searchItems",
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      payload: response,
      fetchedAtMs,
    });

    const rawItems = response.searchResult?.items ?? [];
    // Only backfill the shared per-item cache when no condition filter narrows offersV2 listings
    if (!params.condition || params.condition === "Any") {
      for (const rawItem of rawItems) {
        if (!rawItem.asin) continue;
        const itemAsin = String(rawItem.asin).toUpperCase();
        this.store.setCached({
          cacheKey: this.itemCacheKey(
            params.target.marketplace,
            params.target.partnerTag,
            "Any",
            itemAsin
          ),
          operation: "getItems",
          marketplace: params.target.marketplace,
          partnerTag: params.target.partnerTag,
          asin: itemAsin,
          payload: rawItem,
          fetchedAtMs,
        });
      }
    }

    return {
      site: params.target.alias,
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      totalResultCount: response.searchResult?.totalResultCount ?? rawItems.length,
      searchUrl: response.searchResult?.searchURL ?? null,
      fromCache: false,
      items: rawItems.map((item) =>
        normalizeCatalogItem(item, params.target, fetchedAtMs, false)
      ),
    };
  }

  async getVariations(params: {
    target: ResolvedTargetSite;
    asin: string;
    variationCount?: number;
    variationPage?: number;
    condition?: ItemCondition;
    refresh?: boolean;
  }): Promise<GetVariationsResult> {
    const cleanAsin = String(params.asin).trim().toUpperCase();
    if (!ASIN_REGEX.test(cleanAsin)) {
      throw new Error(`Invalid ASIN '${params.asin}'. Expected 10 uppercase alphanumeric characters.`);
    }

    const body: Record<string, unknown> = {
      asin: cleanAsin,
      variationCount: params.variationCount ?? 10,
      variationPage: params.variationPage ?? 1,
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      resources: [...DEFAULT_VARIATION_RESOURCES],
    };
    if (params.condition) body.condition = params.condition;

    const queryKey = this.queryCacheKey("getVariations", params.target, body);

    interface RawVariationDimensionObj {
      name?: string;
      displayName?: string;
      values?: string[];
    }

    interface RawVariationsEnvelope {
      variationsResult?: {
        items?: RawCatalogItem[];
        variationSummary?: {
          variationCount?: number;
          pageCount?: number;
          variationDimension?: string[];
          variationDimensions?: Array<string | RawVariationDimensionObj>;
          price?: {
            lowestPrice?: { money?: RawMoney; displayAmount?: string };
            highestPrice?: { money?: RawMoney; displayAmount?: string };
          };
        };
      };
    }

    const extractDimensions = (
      summary?: NonNullable<RawVariationsEnvelope["variationsResult"]>["variationSummary"]
    ): { names: string[]; details: VariationDimensionDetail[] } => {
      const details: VariationDimensionDetail[] = [];
      const names: string[] = [];
      const rawDims = summary?.variationDimensions ?? summary?.variationDimension ?? [];
      for (const entry of rawDims) {
        if (typeof entry === "string") {
          if (entry.trim()) names.push(entry.trim());
        } else if (entry && typeof entry === "object") {
          const displayName = entry.displayName ?? entry.name ?? "";
          const name = entry.name ?? entry.displayName ?? "";
          if (displayName) names.push(displayName);
          if (name || displayName) {
            details.push({
              name,
              displayName: displayName || name,
              values: Array.isArray(entry.values) ? entry.values.map(String) : [],
            });
          }
        }
      }
      return { names, details };
    };

    if (!params.refresh) {
      const cached = this.store.getCached<RawVariationsEnvelope>(queryKey);
      if (cached) {
        const vr = cached.payload.variationsResult;
        const summary = vr?.variationSummary;
        const dims = extractDimensions(summary);
        return {
          site: params.target.alias,
          marketplace: params.target.marketplace,
          partnerTag: params.target.partnerTag,
          asin: cleanAsin,
          variationCount: summary?.variationCount ?? vr?.items?.length ?? 0,
          pageCount: summary?.pageCount ?? 0,
          variationDimensions: dims.names,
          variationDimensionDetails: dims.details,
          lowestPriceDisplay:
            summary?.price?.lowestPrice?.money?.displayAmount ??
            summary?.price?.lowestPrice?.displayAmount ??
            null,
          highestPriceDisplay:
            summary?.price?.highestPrice?.money?.displayAmount ??
            summary?.price?.highestPrice?.displayAmount ??
            null,
          fromCache: true,
          items: (vr?.items ?? []).map((item) =>
            normalizeCatalogItem(item, params.target, cached.fetchedAtMs, true)
          ),
        };
      }
    }

    let response: RawVariationsEnvelope;
    try {
      response = await this.postCatalogOperation<RawVariationsEnvelope>(
        "getVariations",
        params.target,
        body
      );
    } catch (err) {
      if (err instanceof CreatorsApiError && err.isNotFound) {
        response = {
          variationsResult: {
            items: [],
            variationSummary: { variationCount: 0, pageCount: 0, variationDimensions: [] },
          },
        };
      } else {
        throw err;
      }
    }
    const fetchedAtMs = Date.now();

    this.store.setCached({
      cacheKey: queryKey,
      operation: "getVariations",
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      asin: cleanAsin,
      payload: response,
      fetchedAtMs,
    });

    const vr = response.variationsResult;
    const summary = vr?.variationSummary;
    const rawItems = vr?.items ?? [];
    const dims = extractDimensions(summary);

    return {
      site: params.target.alias,
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      asin: cleanAsin,
      variationCount: summary?.variationCount ?? rawItems.length,
      pageCount: summary?.pageCount ?? (rawItems.length > 0 ? 1 : 0),
      variationDimensions: dims.names,
      variationDimensionDetails: dims.details,
      lowestPriceDisplay:
        summary?.price?.lowestPrice?.money?.displayAmount ??
        summary?.price?.lowestPrice?.displayAmount ??
        null,
      highestPriceDisplay:
        summary?.price?.highestPrice?.money?.displayAmount ??
        summary?.price?.highestPrice?.displayAmount ??
        null,
      fromCache: false,
      items: rawItems.map((item) =>
        normalizeCatalogItem(item, params.target, fetchedAtMs, false)
      ),
    };
  }

  /**
   * Fetches browse node metadata (including recursive ancestor ladder and direct children)
   * with positive numeric validation, per-node 23h caching, and automatic 10-ID chunking.
   */
  async getBrowseNodes(params: {
    target: ResolvedTargetSite;
    browseNodeIds: ReadonlyArray<string>;
    refresh?: boolean;
  }): Promise<GetBrowseNodesResult> {
    const validIds: string[] = [];
    const seen = new Set<string>();
    const errors: ApiItemError[] = [];

    for (const raw of params.browseNodeIds) {
      const clean = String(raw).trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);

      if (!BROWSE_NODE_ID_REGEX.test(clean)) {
        errors.push({
          code: "InvalidBrowseNodeIdFormat",
          message: `'${raw}' is not a valid positive numeric browseNodeId.`,
          asin: null,
        });
        continue;
      }
      validIds.push(clean);
    }

    if (validIds.length === 0 && errors.length === 0) {
      throw new Error("Provide at least one browseNodeId.");
    }

    const resolvedById = new Map<string, NormalizedBrowseNode>();
    const uncachedIds: string[] = [];
    let cacheHits = 0;

    for (const id of validIds) {
      if (!params.refresh) {
        const cached = this.store.getCached<RawBrowseNode>(
          this.browseNodeCacheKey(params.target.marketplace, params.target.partnerTag, id)
        );
        if (cached) {
          resolvedById.set(id, normalizeBrowseNode(cached.payload));
          cacheHits++;
          continue;
        }
      }
      uncachedIds.push(id);
    }

    interface RawBrowseNodesEnvelope {
      browseNodesResult?: { browseNodes?: RawBrowseNode[] };
      errors?: RawApiError[];
    }

    let apiBatchesExecuted = 0;

    for (let i = 0; i < uncachedIds.length; i += MAX_BROWSE_NODES_BATCH) {
      const chunk = uncachedIds.slice(i, i + MAX_BROWSE_NODES_BATCH);
      const body: Record<string, unknown> = {
        browseNodeIds: chunk,
        marketplace: params.target.marketplace,
        partnerTag: params.target.partnerTag,
        resources: [...DEFAULT_BROWSE_NODE_RESOURCES],
      };

      let response: RawBrowseNodesEnvelope;
      try {
        response = await this.postCatalogOperation<RawBrowseNodesEnvelope>(
          "getBrowseNodes",
          params.target,
          body
        );
      } catch (err) {
        if (err instanceof CreatorsApiError && err.isNotFound) {
          apiBatchesExecuted++;
          for (const missingId of chunk) {
            errors.push({
              code: err.errorType ?? "ResourceNotFoundException",
              message: `Browse node ${missingId}: ${err.message}`,
              asin: null,
            });
          }
          continue;
        }
        throw err;
      }

      apiBatchesExecuted++;
      const fetchedAtMs = Date.now();

      for (const rawNode of response.browseNodesResult?.browseNodes ?? []) {
        if (!rawNode.id) continue;
        const nodeId = String(rawNode.id);
        this.store.setCached({
          cacheKey: this.browseNodeCacheKey(
            params.target.marketplace,
            params.target.partnerTag,
            nodeId
          ),
          operation: "getBrowseNodes",
          marketplace: params.target.marketplace,
          partnerTag: params.target.partnerTag,
          payload: rawNode,
          fetchedAtMs,
        });
        resolvedById.set(nodeId, normalizeBrowseNode(rawNode));
      }

      for (const apiErr of response.errors ?? []) {
        errors.push({
          code: apiErr.code ?? "BrowseNodeError",
          message: apiErr.message ?? "Unknown Amazon browse node error",
          asin: null,
        });
      }
    }

    const orderedNodes = validIds
      .map((id) => resolvedById.get(id))
      .filter((node): node is NormalizedBrowseNode => node !== undefined);

    return {
      site: params.target.alias,
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      requestedCount: validIds.length,
      returnedCount: orderedNodes.length,
      cacheHits,
      apiBatchesExecuted,
      fromCache: apiBatchesExecuted === 0 && cacheHits > 0,
      browseNodes: orderedNodes,
      errors,
    };
  }

  /**
   * Diagnostic connectivity check: mints an LwA OAuth token and runs a minimal
   * 1-item SearchItems probe to verify Associates API eligibility and partnerTag.
   */
  async runDoctorCheck(target: ResolvedTargetSite): Promise<DoctorCheckResult> {
    const startedMs = Date.now();
    let oauthOk = false;
    let catalogOk = false;
    let sampleItemTitle: string | null = null;
    let errorMessage: string | null = null;

    try {
      await this.getAccessToken(target, true);
      oauthOk = true;

      const probe = await this.postCatalogOperation<{
        searchResult?: { items?: RawCatalogItem[] };
      }>("searchItems", target, {
        keywords: "book",
        searchIndex: "All",
        itemCount: 1,
        itemPage: 1,
        marketplace: target.marketplace,
        partnerTag: target.partnerTag,
        resources: ["itemInfo.title"],
      });
      catalogOk = true;
      sampleItemTitle = probe.searchResult?.items?.[0]?.itemInfo?.title?.displayValue ?? null;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    return {
      ok: oauthOk && catalogOk,
      site: target.alias,
      marketplace: target.marketplace,
      partnerTag: target.partnerTag,
      region: target.region,
      credentialVersion: target.version,
      tokenEndpoint: target.tokenEndpoint,
      oauthOk,
      catalogOk,
      sampleItemTitle,
      latencyMs: Date.now() - startedMs,
      error: errorMessage,
    };
  }
}
