import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { runAsinAudit } from "./core/auditor.js";
import {
  loadConfiguredSites,
  resolveAuditRootDir,
  resolveTargetSite,
} from "./core/config.js";
import { AmazonCreatorsClient } from "./core/creators-client.js";
import {
  AuditInputSchema,
  GetBrowseNodesInputSchema,
  GetItemsInputSchema,
  GetVariationsInputSchema,
  SearchInputSchema,
} from "./core/schemas.js";
import { CreatorsSqliteStore } from "./core/sqlite-store.js";

const SERVER_INSTRUCTIONS =
  "Multi-site Amazon Creators API v1 server. Call amazon_list_sites first to discover configured site aliases. Preserve returned detailPageURL verbatim with rel='nofollow sponsored noopener', and display priceTimestampLabel + associatesDisclaimer alongside prices.";

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function createAmazonMcpServer(store: CreatorsSqliteStore): McpServer {
  const client = new AmazonCreatorsClient(store);

  const server = new McpServer(
    {
      name: "amazon-creators-kit",
      version: "1.1.1",
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  server.registerTool(
    "amazon_list_sites",
    {
      title: "List Configured Amazon Associates Sites",
      description:
        "Lists configured Amazon Associates site aliases, target marketplaces, partner tags, and LwA v3.x credential regions.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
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
        return errorResult(
          err instanceof Error ? err.message : "Failed to load site routing configuration"
        );
      }
    }
  );

  server.registerTool(
    "amazon_search_items",
    {
      title: "Search Amazon Creators Catalog",
      description:
        "Searches Amazon Creators API (/catalog/v1/searchItems) with automatic LwA v3.x regional auth, cross-process SQLite rate limiting, 23-hour caching, dealDetails, and Associates price disclaimer metadata.",
      inputSchema: SearchInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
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
        "Fetches product details, offersV2 pricing, dealDetails, availability, images, and attributed detailPageURLs from /catalog/v1/getItems. Consults the 23-hour SQLite cache per ASIN and auto-chunks cache misses into batches of 10 ASINs per API call.",
      inputSchema: GetItemsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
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
        "Queries /catalog/v1/getVariations for size/color/style child ASINs, variation dimensions, price spread, stock status, dealDetails, and attributed links.",
      inputSchema: GetVariationsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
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
        "Queries /catalog/v1/getBrowseNodes for category metadata (display name, context-free name, root flag), recursive ancestor chains, and direct child subcategories (auto-chunked 10 IDs per API call).",
      inputSchema: GetBrowseNodesInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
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
      title: "Audit ASINs or Workspace Content for Dead, OOS & Untagged Links",
      description:
        "Audits explicit ASINs and/or scans local workspace files (jailed to AMAZON_AUDIT_ROOT or cwd; skips symlinks and files >5 MiB) for Amazon links and ASIN attributes. Flags DEAD_OR_INACCESSIBLE, OUT_OF_STOCK, WRONG_MARKETPLACE, MISSING_TAG, TAG_MISMATCH, and NON_BUY_BOX_ONLY. Omits clean HEALTHY entries by default to protect context window.",
      inputSchema: AuditInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        if (!input.asins?.length && !input.scanPaths?.length && !input.asinFiles?.length) {
          return errorResult(
            "Provide at least one of 'asins', 'scanPaths', or 'asinFiles' to run an audit."
          );
        }
        const target = resolveTargetSite(input);
        const report = await runAsinAudit({
          client,
          target,
          explicitAsins: input.asins,
          scanPaths: input.scanPaths,
          asinFiles: input.asinFiles,
          rootDir: resolveAuditRootDir(),
          allowPreorder: input.allowPreorder,
          includeHealthy: input.includeHealthy,
          maxOccurrencesPerAsin: input.maxOccurrencesPerAsin,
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
  let shuttingDown = false;

  const closeStore = () => {
    try {
      store.close();
    } catch {
      // already closed
    }
  };

  // serveStdio (MCP TS SDK v2) owns the stdio transport and returns a StdioServerHandle
  // with close(): Promise<void>. stdout is the JSON-RPC protocol channel — never console.log here.
  const handle = serveStdio(() => createAmazonMcpServer(store), {
    onerror: (error) => {
      console.error("[amazon-creators-kit] MCP transport error:", error);
    },
  });

  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle
      .close()
      .catch(() => {})
      .finally(() => {
        closeStore();
        process.exit(exitCode);
      });
  };

  // When the MCP host closes stdin (EOF), StdioServerTransport closes gracefully after
  // flushing in-flight responses; beforeExit/exit guarantees SQLite WAL checkpoint & close.
  process.once("beforeExit", closeStore);
  process.once("exit", closeStore);
  process.once("SIGINT", () => shutdown(0));
  process.once("SIGTERM", () => shutdown(0));
}
