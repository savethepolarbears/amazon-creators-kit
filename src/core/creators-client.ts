import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ResolvedTargetSite } from "./config.js";
import { CACHE_TTL_MS, CreatorsSqliteStore } from "./sqlite-store.js";

const CREATORS_API_BASE_URL = "https://creatorsapi.amazon/catalog/v1";
const LWA_SCOPE = "creatorsapi::default";
const HTTP_TIMEOUT_MS = 20_000;
const MAX_GET_ITEMS_BATCH = 10;

export const ASIN_REGEX = /^[A-Z0-9]{10}$/;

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

export const DEFAULT_VARIATION_RESOURCES = [
  ...DEFAULT_ITEM_RESOURCES,
  "variationAttributes",
  "variationSummary.price.lowestPrice",
  "variationSummary.price.highestPrice",
  "variationSummary.variationDimension",
] as const;

export const DEFAULT_BROWSE_NODE_RESOURCES = [
  "browseNodeInfo.browseNodes",
  "browseNodeInfo.ancestors",
] as const;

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

export interface GetVariationsResult {
  site: string;
  marketplace: string;
  partnerTag: string;
  asin: string;
  variationCount: number;
  pageCount: number;
  variationDimensions: string[];
  lowestPriceDisplay: string | null;
  highestPriceDisplay: string | null;
  fromCache: boolean;
  items: NormalizedCatalogItem[];
}

export interface NormalizedBrowseNode {
  id: string;
  displayName: string | null;
  contextFreeName: string | null;
  isRoot: boolean;
  ancestorIds: string[];
  ancestorNames: string[];
}

export interface GetBrowseNodesResult {
  site: string;
  marketplace: string;
  partnerTag: string;
  requestedCount: number;
  returnedCount: number;
  fromCache: boolean;
  browseNodes: NormalizedBrowseNode[];
  errors: ApiItemError[];
}

interface RawMoney {
  amount?: number;
  currency?: string;
  displayAmount?: string;
}

interface RawOfferListingV2 {
  isBuyBoxWinner?: boolean;
  condition?: { value?: string };
  merchantInfo?: { name?: string };
  availability?: {
    type?: string;
    message?: string;
  };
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

interface RawBrowseNode {
  id?: string;
  displayName?: string;
  contextFreeName?: string;
  isRoot?: boolean;
  ancestors?: Array<{ id?: string; displayName?: string }>;
}

interface RawApiError {
  code?: string;
  message?: string;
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

function extractAsinFromErrorMessage(message: string): string | null {
  const match = /\b([A-Z0-9]{10})\b/.exec(message);
  return match?.[1] ?? null;
}

export class AmazonCreatorsClient {
  constructor(
    private readonly store: CreatorsSqliteStore,
    private readonly fetchFn: typeof fetch = globalThis.fetch.bind(globalThis)
  ) {}

  private itemCacheKey(marketplace: string, partnerTag: string, asin: string): string {
    return `item:${marketplace}:${partnerTag}:${asin}`;
  }

  private queryCacheKey(operation: string, target: ResolvedTargetSite, payload: Record<string, unknown>): string {
    const digest = createHash("sha256")
      .update(JSON.stringify({ marketplace: target.marketplace, partnerTag: target.partnerTag, payload }))
      .digest("hex")
      .slice(0, 24);
    return `${operation}:${target.marketplace}:${target.partnerTag}:${digest}`;
  }

  private async getAccessToken(target: ResolvedTargetSite, forceRefresh = false): Promise<string> {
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
    const bucketKey = `${target.region}:${target.marketplace}:${target.partnerTag}`;
    let refreshedAfter401 = false;

    for (let attempt = 0; attempt < 3; attempt++) {
      await this.store.acquireRateLimitSlot(bucketKey, target.tpsLimit);
      const token = await this.getAccessToken(target, refreshedAfter401);

      const response = await this.fetchFn(`${CREATORS_API_BASE_URL}/${operation}`, {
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

      if (response.status === 401 && !refreshedAfter401) {
        this.store.invalidateToken(target.region);
        refreshedAfter401 = true;
        continue;
      }

      if (response.status === 429 && attempt < 2) {
        const backoffMs = 2000 * (attempt + 1) + Math.floor(Math.random() * 400);
        this.store.penalizeRateLimit(bucketKey, backoffMs);
        await delay(backoffMs);
        continue;
      }

      const rawText = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error(
          `Creators API ${operation} HTTP ${response.status}: Non-JSON response (${response.statusText})`
        );
      }

      if (!response.ok) {
        const errPayload = parsed as { errors?: RawApiError[]; message?: string };
        const detail =
          errPayload.errors?.map((e) => `${e.code ?? "Error"}: ${e.message ?? ""}`).join("; ") ||
          errPayload.message ||
          response.statusText;
        throw new Error(`Creators API ${operation} HTTP ${response.status}: ${detail}`);
      }

      return parsed as TResponse;
    }

    throw new Error(`Creators API ${operation} exhausted retry budget.`);
  }

  /**
   * Fetches arbitrary lists of ASINs by consulting the 23-hour SQLite cache first
   * and auto-chunking uncached ASINs into groups of 10 per GetItems transaction.
   */
  async getItems(params: {
    target: ResolvedTargetSite;
    asins: ReadonlyArray<string>;
    condition?: "Any" | "New" | "Used" | "Collectible" | "Refurbished";
    refresh?: boolean;
  }): Promise<GetItemsBatchResult> {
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
          this.itemCacheKey(params.target.marketplace, params.target.partnerTag, asin)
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

      const response = await this.postCatalogOperation<{
        itemsResult?: { items?: RawCatalogItem[] };
        errors?: RawApiError[];
      }>("getItems", params.target, body);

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
        const matchedAsin = extractAsinFromErrorMessage(msg);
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
    sortBy?:
      | "Relevance"
      | "AvgCustomerReviews"
      | "Featured"
      | "NewestArrivals"
      | "Price:HighToLow"
      | "Price:LowToHigh";
    minPrice?: number;
    maxPrice?: number;
    condition?: "Any" | "New" | "Used" | "Collectible" | "Refurbished";
    refresh?: boolean;
  }): Promise<SearchItemsResult> {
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

    const response = await this.postCatalogOperation<RawSearchEnvelope>(
      "searchItems",
      params.target,
      body
    );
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
    for (const rawItem of rawItems) {
      if (!rawItem.asin) continue;
      const itemAsin = String(rawItem.asin).toUpperCase();
      this.store.setCached({
        cacheKey: this.itemCacheKey(params.target.marketplace, params.target.partnerTag, itemAsin),
        operation: "getItems",
        marketplace: params.target.marketplace,
        partnerTag: params.target.partnerTag,
        asin: itemAsin,
        payload: rawItem,
        fetchedAtMs,
      });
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
    condition?: "Any" | "New" | "Used" | "Collectible" | "Refurbished";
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

    interface RawVariationsEnvelope {
      variationsResult?: {
        items?: RawCatalogItem[];
        variationSummary?: {
          variationCount?: number;
          pageCount?: number;
          variationDimension?: string[];
          price?: {
            lowestPrice?: { money?: RawMoney; displayAmount?: string };
            highestPrice?: { money?: RawMoney; displayAmount?: string };
          };
        };
      };
    }

    if (!params.refresh) {
      const cached = this.store.getCached<RawVariationsEnvelope>(queryKey);
      if (cached) {
        const vr = cached.payload.variationsResult;
        const summary = vr?.variationSummary;
        return {
          site: params.target.alias,
          marketplace: params.target.marketplace,
          partnerTag: params.target.partnerTag,
          asin: cleanAsin,
          variationCount: summary?.variationCount ?? vr?.items?.length ?? 0,
          pageCount: summary?.pageCount ?? 1,
          variationDimensions: summary?.variationDimension ?? [],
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

    const response = await this.postCatalogOperation<RawVariationsEnvelope>(
      "getVariations",
      params.target,
      body
    );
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

    return {
      site: params.target.alias,
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      asin: cleanAsin,
      variationCount: summary?.variationCount ?? rawItems.length,
      pageCount: summary?.pageCount ?? 1,
      variationDimensions: summary?.variationDimension ?? [],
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

  async getBrowseNodes(params: {
    target: ResolvedTargetSite;
    browseNodeIds: ReadonlyArray<string>;
    refresh?: boolean;
  }): Promise<GetBrowseNodesResult> {
    const ids = params.browseNodeIds.map((id) => String(id).trim()).filter(Boolean);
    if (ids.length === 0) throw new Error("Provide at least one browseNodeId.");

    const body: Record<string, unknown> = {
      browseNodeIds: ids,
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      resources: [...DEFAULT_BROWSE_NODE_RESOURCES],
    };

    const queryKey = this.queryCacheKey("getBrowseNodes", params.target, body);

    interface RawBrowseNodesEnvelope {
      browseNodesResult?: { browseNodes?: RawBrowseNode[] };
      errors?: RawApiError[];
    }

    const normalizeNode = (raw: RawBrowseNode): NormalizedBrowseNode => ({
      id: String(raw.id ?? ""),
      displayName: raw.displayName ?? null,
      contextFreeName: raw.contextFreeName ?? null,
      isRoot: raw.isRoot === true,
      ancestorIds: (raw.ancestors ?? []).map((a) => String(a.id ?? "")).filter(Boolean),
      ancestorNames: (raw.ancestors ?? [])
        .map((a) => a.displayName ?? "")
        .filter(Boolean),
    });

    if (!params.refresh) {
      const cached = this.store.getCached<RawBrowseNodesEnvelope>(queryKey);
      if (cached) {
        const nodes = (cached.payload.browseNodesResult?.browseNodes ?? []).map(normalizeNode);
        return {
          site: params.target.alias,
          marketplace: params.target.marketplace,
          partnerTag: params.target.partnerTag,
          requestedCount: ids.length,
          returnedCount: nodes.length,
          fromCache: true,
          browseNodes: nodes,
          errors: (cached.payload.errors ?? []).map((e) => ({
            code: e.code ?? "ItemError",
            message: e.message ?? "Unknown Amazon error",
            asin: null,
          })),
        };
      }
    }

    const response = await this.postCatalogOperation<RawBrowseNodesEnvelope>(
      "getBrowseNodes",
      params.target,
      body
    );
    const fetchedAtMs = Date.now();

    this.store.setCached({
      cacheKey: queryKey,
      operation: "getBrowseNodes",
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      payload: response,
      fetchedAtMs,
    });

    const nodes = (response.browseNodesResult?.browseNodes ?? []).map(normalizeNode);
    return {
      site: params.target.alias,
      marketplace: params.target.marketplace,
      partnerTag: params.target.partnerTag,
      requestedCount: ids.length,
      returnedCount: nodes.length,
      fromCache: false,
      browseNodes: nodes,
      errors: (response.errors ?? []).map((e) => ({
        code: e.code ?? "ItemError",
        message: e.message ?? "Unknown Amazon error",
        asin: null,
      })),
    };
  }
}
