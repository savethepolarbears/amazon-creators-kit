import * as z from "zod/v4";

export const ASIN_REGEX = /^[A-Z0-9]{10}$/;
export const BROWSE_NODE_ID_REGEX = /^\d+$/;

export const RegionSchema = z.enum(["NA", "EU", "FE"]);

export const ConditionSchema = z.enum([
  "Any",
  "New",
  "Used",
  "Collectible",
  "Refurbished",
]);

export const SortBySchema = z.enum([
  "Relevance",
  "AvgCustomerReviews",
  "Featured",
  "NewestArrivals",
  "Price:HighToLow",
  "Price:LowToHigh",
]);

export const MerchantSchema = z.enum(["All", "Amazon"]);

export const DeliveryFlagSchema = z.enum([
  "AmazonGlobal",
  "FreeShipping",
  "FulfilledByAmazon",
  "Prime",
]);

export const AsinSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(ASIN_REGEX, "10-character alphanumeric ASIN required");

export const BrowseNodeIdSchema = z
  .string()
  .trim()
  .regex(BROWSE_NODE_ID_REGEX, "Positive numeric browseNodeId required");

export const SiteTargetFields = {
  site: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Configured site alias from AMAZON_SITES_JSON. Falls back to AMAZON_DEFAULT_SITE."),
  marketplace: z
    .string()
    .trim()
    .min(4)
    .optional()
    .describe(
      "Amazon storefront override (e.g. www.amazon.com, amazon.de). Can override a site's marketplace or pair with partnerTag."
    ),
  partnerTag: z
    .string()
    .trim()
    .min(3)
    .optional()
    .describe(
      "Amazon Associates Partner Tag override. Can override a site's partnerTag or pair with marketplace."
    ),
  region: RegionSchema.optional().describe(
    "Optional LwA credential region override (NA=v3.1, EU=v3.2, FE=v3.3) for token-endpoint selection."
  ),
};

export const DoctorInputSchema = z.object({
  ...SiteTargetFields,
});

export const SearchInputSchema = z
  .object({
    ...SiteTargetFields,
    keywords: z.string().trim().min(1, "Search keywords are required").describe("Product search keywords"),
    searchIndex: z
      .string()
      .trim()
      .min(1)
      .default("All")
      .describe("Amazon department searchIndex (defaults to All)"),
    browseNodeId: BrowseNodeIdSchema.optional().describe(
      "Optional positive numeric Amazon browseNodeId to narrow search results to a category"
    ),
    brand: z.string().trim().min(1).optional().describe("Optional brand name filter"),
    merchant: MerchantSchema.optional().describe("Optional merchant filter ('All' or 'Amazon')"),
    itemCount: z.number().int().min(1).max(10).default(10).describe("Items per page (1-10)"),
    itemPage: z.number().int().min(1).max(10).default(1).describe("Result page (1-10)"),
    sortBy: SortBySchema.optional().describe("Result sort order"),
    minPrice: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Minimum price in lowest currency denomination (e.g. cents: 2500 = $25.00)"),
    maxPrice: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Maximum price in lowest currency denomination (e.g. cents: 10000 = $100.00)"),
    minReviewsRating: z
      .number()
      .int()
      .min(1)
      .max(4)
      .optional()
      .describe("Minimum customer review rating (1-4 stars)"),
    minSavingPercent: z
      .number()
      .int()
      .min(1)
      .max(99)
      .optional()
      .describe("Minimum savings percentage (1-99)"),
    deliveryFlags: z
      .array(DeliveryFlagSchema)
      .min(1)
      .max(4)
      .optional()
      .describe("Optional shipping/fulfillment filters (e.g. ['Prime', 'FreeShipping'])"),
    condition: ConditionSchema.optional(),
    refresh: z.boolean().default(false).describe("Bypass 23-hour SQLite cache and force live API call"),
  })
  .refine(
    (v) => v.minPrice === undefined || v.maxPrice === undefined || v.minPrice <= v.maxPrice,
    {
      message: "minPrice must be less than or equal to maxPrice",
      path: ["minPrice"],
    }
  );

export const GetItemsInputSchema = z.object({
  ...SiteTargetFields,
  asins: z
    .array(AsinSchema)
    .min(1, "Provide at least one ASIN")
    .max(100, "Maximum 100 ASINs per call")
    .describe("List of 1 to 100 ASINs (automatically chunked 10 per API request)"),
  condition: ConditionSchema.optional(),
  refresh: z.boolean().default(false).describe("Bypass 23-hour SQLite cache"),
});

export const GetVariationsInputSchema = z.object({
  ...SiteTargetFields,
  asin: AsinSchema.describe("Parent or child ASIN"),
  variationCount: z.number().int().min(1).max(10).default(10).describe("Variations per page (1-10)"),
  variationPage: z.number().int().min(1).max(10).default(1).describe("Variation result page (1-10)"),
  condition: ConditionSchema.optional(),
  refresh: z.boolean().default(false).describe("Bypass 23-hour SQLite cache"),
});

export const GetBrowseNodesInputSchema = z.object({
  ...SiteTargetFields,
  browseNodeIds: z
    .array(BrowseNodeIdSchema)
    .min(1, "Provide at least one browseNodeId")
    .max(100, "Maximum 100 browse node IDs per call")
    .describe("List of 1 to 100 positive numeric browse node IDs (automatically chunked 10 per API request)"),
  refresh: z.boolean().default(false).describe("Bypass 23-hour SQLite cache"),
});

export const AuditInputSchema = z.object({
  ...SiteTargetFields,
  asins: z
    .array(z.string().trim().min(1))
    .optional()
    .describe("Optional explicit ASIN list to audit"),
  scanPaths: z
    .array(z.string().trim().min(1))
    .optional()
    .describe(
      "Optional local file or directory paths (jailed to AMAZON_AUDIT_ROOT / cwd in MCP mode) to scan for Amazon links and ASIN attributes"
    ),
  asinFiles: z
    .array(z.string().trim().min(1))
    .optional()
    .describe("Optional plain-text files containing one ASIN/ISBN-10 per line or delimiter"),
  allowPreorder: z.boolean().default(false).describe("Treat PREORDER items as HEALTHY"),
  offline: z
    .boolean()
    .default(false)
    .describe(
      "Skip live Creators API catalog lookups and check link marketplaces, partner tags, and shortlinks locally without credentials or API quota"
    ),
  failOnWarnings: z
    .boolean()
    .default(false)
    .describe("Treat monetization warnings (WRONG_MARKETPLACE, MISSING_TAG, TAG_MISMATCH, NON_BUY_BOX_ONLY) as audit issues"),
  includeHealthy: z
    .boolean()
    .default(false)
    .describe("Include HEALTHY items in entries output (defaults to false to keep output concise)"),
  maxOccurrencesPerAsin: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Maximum file:line occurrences returned per ASIN"),
  refresh: z.boolean().default(false).describe("Bypass 23-hour SQLite cache for live stock verification"),
});

export type CreatorsRegion = z.infer<typeof RegionSchema>;
export type ItemCondition = z.infer<typeof ConditionSchema>;
export type SearchSortBy = z.infer<typeof SortBySchema>;
export type SearchMerchant = z.infer<typeof MerchantSchema>;
export type SearchDeliveryFlag = z.infer<typeof DeliveryFlagSchema>;
