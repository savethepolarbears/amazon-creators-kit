import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { runAsinAudit } from "./core/auditor.js";
import { loadConfiguredSites, resolveTargetSite } from "./core/config.js";
import { ASIN_REGEX, AmazonCreatorsClient } from "./core/creators-client.js";
import { CreatorsSqliteStore } from "./core/sqlite-store.js";

const SiteTargetFields = {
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
    .describe("Explicit Amazon storefront override (e.g. www.amazon.com, www.amazon.de) when paired with partnerTag"),
  partnerTag: z
    .string()
    .trim()
    .min(3)
    .optional()
    .describe("Explicit Amazon Associates Partner Tag override when paired with marketplace"),
};

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function createAmazonMcpServer(store: CreatorsSqliteStore): McpServer {
  const client = new AmazonCreatorsClient(store);

  const server = new McpServer({
    name: "amazon-creators-kit",
    version: "1.0.0",
  });

  server.registerTool(
    "amazon_list_sites",
    {
      title: "List Configured Amazon Associates Sites",
      description:
        "Lists configured Amazon Associates site aliases, target marketplaces, partner tags, and LwA v3.x credential regions.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const sites = Array.from(loadConfiguredSites().values());
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  defaultSite: process.env.AMAZON_DEFAULT_SITE ?? null,
                  sites,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : "Failed to load site routing configuration");
      }
    }
  );

  server.registerTool(
    "amazon_search_items",
    {
      title: "Search Amazon Creators Catalog",
      description:
        "Searches Amazon Creators API (/catalog/v1/searchItems) with automatic LwA v3.x regional auth, cross-process SQLite rate limiting, 23-hour caching, and Associates price disclaimer metadata.",
      inputSchema: z.object({
        ...SiteTargetFields,
        keywords: z.string().trim().min(1).describe("Product search keywords"),
        searchIndex: z.string().trim().default("All").describe("Amazon department searchIndex (defaults to All)"),
        itemCount: z.number().int().min(1).max(10).default(10).describe("Items per page (1-10)"),
        itemPage: z.number().int().min(1).max(10).default(1).describe("Result page (1-10)"),
        sortBy: z
          .enum([
            "Relevance",
            "AvgCustomerReviews",
            "Featured",
            "NewestArrivals",
            "Price:HighToLow",
            "Price:LowToHigh",
          ])
          .optional()
          .describe("Result sort order"),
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
        condition: z.enum(["Any", "New", "Used", "Collectible", "Refurbished"]).optional(),
        refresh: z.boolean().default(false).describe("Bypass 23-hour SQLite cache and force live API call"),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const target = resolveTargetSite(input);
        const result = await client.searchItems({
          target,
          keywords: input.keywords,
          searchIndex: input.searchIndex,
          itemCount: input.itemCount,
          itemPage: input.itemPage,
          sortBy: input.sortBy,
          minPrice: input.minPrice,
          maxPrice: input.maxPrice,
          condition: input.condition,
          refresh: input.refresh,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : "Amazon searchItems failed");
      }
    }
  );

  server.registerTool(
    "amazon_get_items",
    {
      title: "Lookup Amazon Items by ASIN (Auto-Batched)",
      description:
        "Fetches product details, offersV2 pricing, availability, images, and attributed detailPageURLs from /catalog/v1/getItems. Consults the 23-hour SQLite cache per ASIN and auto-chunks cache misses into batches of 10 ASINs per API call.",
      inputSchema: z.object({
        ...SiteTargetFields,
        asins: z
          .array(z.string().trim().toUpperCase().regex(ASIN_REGEX, "10-character alphanumeric ASIN required"))
          .min(1)
          .max(100)
          .describe("List of 1 to 100 ASINs (automatically chunked 10 per API request)"),
        condition: z.enum(["Any", "New", "Used", "Collectible", "Refurbished"]).optional(),
        refresh: z.boolean().default(false).describe("Bypass 23-hour SQLite cache"),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const target = resolveTargetSite(input);
        const result = await client.getItems({
          target,
          asins: input.asins,
          condition: input.condition,
          refresh: input.refresh,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : "Amazon getItems failed");
      }
    }
  );

  server.registerTool(
    "amazon_get_variations",
    {
      title: "Get Amazon Child Variations & Price Spread",
      description:
        "Queries /catalog/v1/getVariations for size/color/style child ASINs, variation dimensions, price spread, stock status, and attributed links.",
      inputSchema: z.object({
        ...SiteTargetFields,
        asin: z
          .string()
          .trim()
          .toUpperCase()
          .regex(ASIN_REGEX, "10-character alphanumeric ASIN required")
          .describe("Parent or child ASIN"),
        variationCount: z.number().int().min(1).max(10).default(10).describe("Variations per page (1-10)"),
        variationPage: z.number().int().min(1).max(10).default(1).describe("Variation result page (1-10)"),
        condition: z.enum(["Any", "New", "Used", "Collectible", "Refurbished"]).optional(),
        refresh: z.boolean().default(false).describe("Bypass 23-hour SQLite cache"),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const target = resolveTargetSite(input);
        const result = await client.getVariations({
          target,
          asin: input.asin,
          variationCount: input.variationCount,
          variationPage: input.variationPage,
          condition: input.condition,
          refresh: input.refresh,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : "Amazon getVariations failed");
      }
    }
  );

  server.registerTool(
    "amazon_get_browse_nodes",
    {
      title: "Get Amazon Browse Node Categories",
      description:
        "Queries /catalog/v1/getBrowseNodes for category metadata (display name, context-free name, root flag) and ancestor chains for one or more browse node IDs.",
      inputSchema: z.object({
        ...SiteTargetFields,
        browseNodeIds: z
          .array(z.string().trim().min(1))
          .min(1)
          .max(10)
          .describe("List of 1 to 10 browse node IDs"),
        refresh: z.boolean().default(false).describe("Bypass 23-hour SQLite cache"),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const target = resolveTargetSite(input);
        const result = await client.getBrowseNodes({
          target,
          browseNodeIds: input.browseNodeIds,
          refresh: input.refresh,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : "Amazon getBrowseNodes failed");
      }
    }
  );

  server.registerTool(
    "amazon_audit_asins",
    {
      title: "Audit ASINs or Content Files for Dead & Out-of-Stock Links",
      description:
        "Audits explicit ASINs and/or recursively scans local Markdown/MDX/HTML/JSON files for Amazon links, batch-checking 10 ASINs per API call to flag DEAD_OR_INACCESSIBLE and OUT_OF_STOCK products.",
      inputSchema: z.object({
        ...SiteTargetFields,
        asins: z
          .array(z.string().trim().min(1))
          .optional()
          .describe("Optional explicit ASIN list to audit"),
        scanPaths: z
          .array(z.string().trim().min(1))
          .optional()
          .describe("Optional local file or directory paths to scan for Amazon /dp/ links and ASIN attributes"),
        allowPreorder: z.boolean().default(false).describe("Treat PREORDER items as HEALTHY"),
        refresh: z.boolean().default(false).describe("Bypass 23-hour SQLite cache for live stock verification"),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        if (!input.asins?.length && !input.scanPaths?.length) {
          return errorResult("Provide at least one of 'asins' or 'scanPaths' to run an audit.");
        }
        const target = resolveTargetSite(input);
        const report = await runAsinAudit({
          client,
          target,
          explicitAsins: input.asins,
          scanPaths: input.scanPaths,
          allowPreorder: input.allowPreorder,
          refresh: input.refresh,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
        };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : "Amazon ASIN audit failed");
      }
    }
  );

  return server;
}

export function startMcpStdioServer(): void {
  const store = new CreatorsSqliteStore();
  // serveStdio (MCP TS SDK v2) returns void and owns the stdio transport;
  // it calls the factory once per connection. stdout is the protocol
  // channel — never console.log here.
  serveStdio(() => createAmazonMcpServer(store));

  const shutdown = () => {
    try {
      store.close();
    } catch {
      // already closed
    }
    process.exit(0);
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
