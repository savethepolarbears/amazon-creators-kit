import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

// Isolate config from any developer .env before importing src modules.
process.env.AMAZON_ENV_FILE = join(tmpdir(), "amazon-creators-kit-regressions-nonexistent.env");
process.env.AMAZON_LWA_NA_CLIENT_ID = "na-client-id";
process.env.AMAZON_LWA_NA_CLIENT_SECRET = "na-secret";
process.env.AMAZON_LWA_EU_CLIENT_ID = "eu-client-id";
process.env.AMAZON_LWA_EU_CLIENT_SECRET = "eu-secret";
process.env.AMAZON_TPS_NA = "10";
process.env.AMAZON_TPS_EU = "10";
delete process.env.AMAZON_SITES_JSON;
delete process.env.AMAZON_MARKETPLACE;
delete process.env.AMAZON_PARTNER_TAG;
delete process.env.AMAZON_DEFAULT_SITE;

const { normalizeMarketplace, resolveEnvFilePath, resolveTargetSite, resolveTargetSiteConfig } = await import("../src/core/config.js");
const { CreatorsSqliteStore, NOT_FOUND_CACHE_TTL_MS } = await import("../src/core/sqlite-store.js");
const {
  AmazonCreatorsClient,
  DEFAULT_BROWSE_NODE_RESOURCES,
  DEFAULT_VARIATION_RESOURCES,
} = await import("../src/core/creators-client.js");
const {
  extractAsinsFromListFiles,
  extractAsinsFromPaths,
  extractAsinsFromPathsWithStats,
  runAsinAudit,
} = await import("../src/core/auditor.js");
const { SearchInputSchema } = await import("../src/core/schemas.js");

function rawItem(
  asin: string,
  opts?: {
    inStock?: boolean;
    isBuyBoxWinner?: boolean;
    condition?: string;
    price?: number;
    withDeal?: boolean;
  }
) {
  const inStock = opts?.inStock ?? true;
  const price = opts?.price ?? 19.99;
  return {
    asin,
    detailPageURL: `https://www.amazon.com/dp/${asin}?tag=example-20&linkCode=ogi`,
    images: { primary: { large: { url: "https://m.media-amazon.com/images/I/x.jpg" } } },
    itemInfo: {
      title: { displayValue: `Product ${asin}` },
      byLineInfo: { brand: { displayValue: "Acme" } },
      features: { displayValues: ["feature one"] },
    },
    offersV2: {
      listings: [
        {
          isBuyBoxWinner: opts?.isBuyBoxWinner ?? true,
          condition: { value: opts?.condition ?? "New" },
          merchantInfo: { name: "Amazon.com" },
          availability: {
            type: inStock ? "IN_STOCK" : "OUT_OF_STOCK",
            message: inStock ? "In Stock" : "Currently unavailable",
          },
          ...(opts?.withDeal
            ? {
                dealDetails: {
                  accessType: "PRIME_EXCLUSIVE",
                  badge: "Limited Time Deal",
                  percentClaimed: "42",
                  startTime: "2026-06-05T18:05Z",
                  endTime: "2026-06-06T05:35Z",
                  earlyAccessDurationInMilliseconds: 1800000,
                },
              }
            : {}),
          price: { money: { amount: price, currency: "USD", displayAmount: `$${price.toFixed(2)}` } },
        },
      ],
    },
  };
}

function makeMockFetch(
  handler: (url: string, body: Record<string, unknown>, callIdx: number) => Response | Record<string, unknown>
) {
  let catalogCalls = 0;
  const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchFn = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/auth/o2/token")) {
      return new Response(JSON.stringify({ access_token: "tok-test", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    catalogCalls++;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenBodies.push({ url, body });
    const out = handler(url, body, catalogCalls);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  return { fetchFn, seenBodies, getCatalogCalls: () => catalogCalls };
}

test("P0 #1: getBrowseNodes sends valid resources, unwinds recursive ancestor, returns children, and auto-chunks >10 IDs", async () => {
  assert.deepEqual([...DEFAULT_BROWSE_NODE_RESOURCES], [
    "browseNodes.ancestor",
    "browseNodes.children",
  ]);

  const store = new CreatorsSqliteStore(":memory:");
  const { fetchFn, seenBodies, getCatalogCalls } = makeMockFetch((_url, body) => {
    const ids = body.browseNodeIds as string[];
    return {
      browseNodesResult: {
        browseNodes: ids.map((id) => ({
          id,
          displayName: `Category ${id}`,
          contextFreeName: `Full Category ${id}`,
          isRoot: false,
          salesRank: 12,
          ancestor: {
            id: "1000",
            displayName: "Subjects",
            ancestor: {
              id: "283155",
              displayName: "Books",
            },
          },
          children: [
            { id: `${id}9`, displayName: `Sub ${id}`, contextFreeName: `Full Sub ${id}` },
          ],
        })),
      },
    };
  });

  const client = new AmazonCreatorsClient(store, fetchFn, { retryDelayMultiplier: 0 });
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });
  const ids = Array.from({ length: 12 }, (_, i) => String(100 + i));

  const res = await client.getBrowseNodes({
    target,
    browseNodeIds: [...ids, "not-numeric"],
  });

  assert.equal(getCatalogCalls(), 2); // 10 + 2
  assert.deepEqual(seenBodies[0]?.body.resources, [
    "browseNodes.ancestor",
    "browseNodes.children",
  ]);
  assert.equal(res.returnedCount, 12);
  assert.ok(res.errors.some((e) => e.code === "InvalidBrowseNodeIdFormat"));
  assert.deepEqual(res.browseNodes[0]?.ancestorIds, ["1000", "283155"]);
  assert.deepEqual(res.browseNodes[0]?.ancestorNames, ["Subjects", "Books"]);
  assert.equal(res.browseNodes[0]?.children[0]?.id, "1009");
  assert.equal(res.browseNodes[0]?.salesRank, 12);

  // Second call served from per-node SQLite cache
  const res2 = await client.getBrowseNodes({ target, browseNodeIds: ids });
  assert.equal(res2.apiBatchesExecuted, 0);
  assert.equal(res2.cacheHits, 12);
  assert.equal(res2.fromCache, true);
  store.close();
});

test("P0 #2: directory scan ignores 10-letter prose words in .txt files; explicit --asin-file extracts valid ASINs only", () => {
  const dir = mkdtempSync(join(tmpdir(), "amz-txt-"));
  writeFileSync(
    join(dir, "robots.txt"),
    [
      "User-agent: *",
      "Disallow: /production/javascript/typescript/cloudflare/newsletter/everything/collection",
      "Link: https://www.amazon.com/dp/B09B2SBHQK?tag=example-20",
    ].join("\n")
  );
  const found = extractAsinsFromPaths([dir]);
  assert.deepEqual(Array.from(found.keys()), ["B09B2SBHQK"]);

  const listFile = join(dir, "asins.txt");
  writeFileSync(
    listFile,
    [
      "# Comment with B000000000 ignored",
      "B09B2SBHQK, 0123456789; 012345678X",
      "javascript typescript BACKGROUND",
    ].join("\n")
  );
  const fromList = extractAsinsFromListFiles([listFile]);
  assert.deepEqual(Array.from(fromList.keys()).sort(), [
    "0123456789",
    "012345678X",
    "B09B2SBHQK",
  ]);
});

test("P1 #1: rate-limit bucketKey shares credential+marketplace across different partnerTags", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "amz-rl-")), "state.sqlite");
  const store = new CreatorsSqliteStore(dbPath);
  const { fetchFn } = makeMockFetch((_url, body) => ({
    itemsResult: { items: (body.itemIds as string[]).map((a) => rawItem(a)) },
  }));
  const client = new AmazonCreatorsClient(store, fetchFn, { retryDelayMultiplier: 0 });

  const siteA = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "sitea-20" });
  const siteB = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "siteb-20" });
  await client.getItems({ target: siteA, asins: ["B09B2SBHQK"] });
  await client.getItems({ target: siteB, asins: ["B09B8V1LZ3"] });
  store.close();

  const inspectDb = new DatabaseSync(dbPath);
  const rows = inspectDb.prepare("SELECT bucket_key FROM rate_limits").all() as Array<{
    bucket_key: string;
  }>;
  inspectDb.close();

  assert.equal(rows.length, 1);
  assert.ok(!rows[0]?.bucket_key.includes("sitea-20"));
  assert.ok(!rows[0]?.bucket_key.includes("siteb-20"));
});

test("P1 #2: condition filter isolates item cache and prevents searchItems(Used) from poisoning getItems(Any)", async () => {
  const store = new CreatorsSqliteStore(":memory:");
  const { fetchFn, getCatalogCalls } = makeMockFetch((url, body) => {
    if (url.endsWith("/searchItems")) {
      return {
        searchResult: {
          totalResultCount: 1,
          items: [rawItem("B09B2SBHQK", { condition: "Used", price: 5.0 })],
        },
      };
    }
    const cond = (body.condition as string | undefined) ?? "Any";
    return {
      itemsResult: {
        items: [rawItem("B09B2SBHQK", { condition: cond === "Used" ? "Used" : "New", price: cond === "Used" ? 5.0 : 29.99 })],
      },
    };
  });
  const client = new AmazonCreatorsClient(store, fetchFn, { retryDelayMultiplier: 0 });
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });

  await client.searchItems({ target, keywords: "widget", condition: "Used" });
  const anyRes = await client.getItems({ target, asins: ["B09B2SBHQK"] });
  assert.equal(anyRes.cacheHits, 0);
  assert.equal(anyRes.items[0]?.price?.amount, 29.99);

  const usedRes = await client.getItems({ target, asins: ["B09B2SBHQK"], condition: "Used" });
  assert.equal(usedRes.cacheHits, 0);
  assert.equal(usedRes.items[0]?.price?.amount, 5.0);
  assert.equal(getCatalogCalls(), 3);
  store.close();
});

test("P1 #3: handles ResourceNotFoundException/NoResults cleanly and retries 429 Retry-After & 503", async () => {
  const store = new CreatorsSqliteStore(":memory:");
  let attempt = 0;
  const { fetchFn } = makeMockFetch((url) => {
    if (url.endsWith("/searchItems")) {
      return new Response(
        JSON.stringify({ type: "ResourceNotFoundException", message: "No results found" }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.endsWith("/getVariations")) {
      return new Response(
        JSON.stringify({ errors: [{ code: "NoResults", message: "No variations" }] }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    }
    attempt++;
    if (attempt === 1) {
      return new Response(
        JSON.stringify({ type: "ThrottleException", retryAfterSeconds: 1 }),
        { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "1" } }
      );
    }
    if (attempt === 2) {
      return new Response("Service Unavailable", { status: 503 });
    }
    return { itemsResult: { items: [rawItem("B09B2SBHQK", { withDeal: true })] } };
  });

  const client = new AmazonCreatorsClient(store, fetchFn, { retryDelayMultiplier: 0 });
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });

  const searchRes = await client.searchItems({ target, keywords: "zzzzzz-no-match" });
  assert.equal(searchRes.totalResultCount, 0);
  assert.deepEqual(searchRes.items, []);

  const varRes = await client.getVariations({ target, asin: "B09B2SBHQK" });
  assert.equal(varRes.variationCount, 0);
  assert.deepEqual(varRes.items, []);

  const itemRes = await client.getItems({ target, asins: ["B09B2SBHQK"] });
  assert.equal(itemRes.returnedCount, 1);
  assert.equal(attempt, 3); // 429 -> 503 -> 200
  assert.equal(itemRes.items[0]?.deal?.badge, "Limited Time Deal");
  assert.equal(itemRes.items[0]?.deal?.accessType, "PRIME_EXCLUSIVE");
  assert.equal(itemRes.items[0]?.deal?.percentClaimed, 42);
  store.close();
});

test("P1 #4 & #5: SQLite WAL files get 0600 permissions, composite oauth_tokens PK migrates & avoids thrashing", () => {
  const dir = mkdtempSync(join(tmpdir(), "amz-db-"));
  const dbPath = join(dir, "state.sqlite");

  // Create a legacy v1 schema with single-column region PK first
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE oauth_tokens (
      region TEXT PRIMARY KEY,
      client_id_hash TEXT NOT NULL,
      access_token TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `);
  legacy.close();

  const store = new CreatorsSqliteStore(dbPath);
  store.saveToken("EU", "client-a", "token-a", 3600);
  store.saveToken("EU", "client-b", "token-b", 3600);

  assert.equal(store.getValidToken("EU", "client-a"), "token-a");
  assert.equal(store.getValidToken("EU", "client-b"), "token-b");

  // Verify POSIX 0600 on db and any present WAL/SHM sidecars
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (existsSync(f)) {
      const mode = statSync(f).mode & 0o777;
      assert.equal(mode, 0o600, `Expected 0600 on ${f}, got ${mode.toString(8)}`);
    }
  }

  // Verify purgeAllCache preserves OAuth tokens
  store.setCached({
    cacheKey: "k1",
    operation: "getItems",
    marketplace: "www.amazon.de",
    partnerTag: "tag-21",
    payload: { ok: true },
  });
  assert.equal(store.purgeAllCache(), 1);
  assert.equal(store.getValidToken("EU", "client-a"), "token-a");

  // Verify invalidateToken(region, clientId) only invalidates that credential
  store.invalidateToken("EU", "client-a");
  assert.equal(store.getValidToken("EU", "client-a"), null);
  assert.equal(store.getValidToken("EU", "client-b"), "token-b");
  store.close();
});

test("P1 #6 & P2 #1: auditor enforces rootDir jail, skips symlinks/large files, detects tag/marketplace/buybox warnings & camelCase props", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amz-sec-"));
  const postFile = join(dir, "article.mdx");
  writeFileSync(
    postFile,
    [
      "US link on DE site: https://www.amazon.com/dp/B09B2SBHQK?tag=wrong-20",
      "Missing tag: https://www.amazon.de/dp/B09B8V1LZ3",
      '<ProductCard productAsin="B09B2SBHQK" />',
    ].join("\n")
  );
  // Create a circular symlink inside scanned dir
  symlinkSync(dir, join(dir, "loop-link"));
  // Create an oversized file (tested via small maxFileBytes)
  const bigFile = join(dir, "big.md");
  writeFileSync(bigFile, "x".repeat(500));

  // Verify jail rejects escaping paths
  assert.throws(
    () => extractAsinsFromPaths(["../outside.md"], { rootDir: dir }),
    /escapes allowed audit root/
  );

  const stats = extractAsinsFromPathsWithStats([dir], {
    rootDir: dir,
    maxFileBytes: 250,
  });
  assert.equal(stats.skippedSymlinks, 1);
  assert.equal(stats.skippedLargeFiles, 1);
  assert.deepEqual(Array.from(stats.occurrences.keys()).sort(), ["B09B2SBHQK", "B09B8V1LZ3"]);

  // Audit against DE target and verify monetization warnings + NON_BUY_BOX_ONLY + includeHealthy=false
  const store = new CreatorsSqliteStore(":memory:");
  const { fetchFn } = makeMockFetch(() => ({
    itemsResult: {
      items: [
        rawItem("B09B2SBHQK", { inStock: true, isBuyBoxWinner: false }),
        rawItem("B09B8V1LZ3", { inStock: true, isBuyBoxWinner: true }),
      ],
    },
  }));
  const client = new AmazonCreatorsClient(store, fetchFn, { retryDelayMultiplier: 0 });
  const target = resolveTargetSite({ marketplace: "www.amazon.de", partnerTag: "examplede-21" });

  const report = await runAsinAudit({
    client,
    target,
    scanPaths: [dir],
    rootDir: dir,
    includeHealthy: false,
  });

  const e1 = report.entries.find((e) => e.asin === "B09B2SBHQK");
  const e2 = report.entries.find((e) => e.asin === "B09B8V1LZ3");
  assert.ok(e1?.warnings.some((w) => w.code === "WRONG_MARKETPLACE"));
  assert.ok(e1?.warnings.some((w) => w.code === "TAG_MISMATCH"));
  assert.ok(e1?.warnings.some((w) => w.code === "NON_BUY_BOX_ONLY"));
  assert.ok(e2?.warnings.some((w) => w.code === "MISSING_TAG"));
  assert.ok(report.warningCount >= 4);
  store.close();
});

test("P1 #7: config normalizes bare/uppercase marketplaces and merges single overrides onto --site", () => {
  assert.equal(normalizeMarketplace("AMAZON.DE"), "www.amazon.de");
  assert.equal(normalizeMarketplace("https://amazon.co.uk/dp/B09B2SBHQK"), "www.amazon.co.uk");

  process.env.AMAZON_SITES_JSON = JSON.stringify({
    "us-main": { marketplace: "AMAZON.COM", partnerTag: "orig-20" },
  });

  const tagOverride = resolveTargetSite({ site: "us-main", partnerTag: "experiment-20" });
  assert.equal(tagOverride.marketplace, "www.amazon.com");
  assert.equal(tagOverride.partnerTag, "experiment-20");

  const marketOverride = resolveTargetSite({ site: "us-main", marketplace: "amazon.de" });
  assert.equal(marketOverride.marketplace, "www.amazon.de");
  assert.equal(marketOverride.partnerTag, "orig-20");
  assert.equal(marketOverride.region, "EU");

  delete process.env.AMAZON_SITES_JSON;
  assert.throws(
    () => resolveTargetSite({ partnerTag: "lonely-20" }),
    /Partial override requires/
  );
});

test("P2 #3 & #5: Zod validates minPrice <= maxPrice and runDoctorCheck reports connectivity", async () => {
  const bad = SearchInputSchema.safeParse({
    keywords: "backpack",
    minPrice: 5000,
    maxPrice: 1000,
  });
  assert.equal(bad.success, false);

  const store = new CreatorsSqliteStore(":memory:");
  const { fetchFn } = makeMockFetch(() => ({
    searchResult: { items: [rawItem("B09B2SBHQK")] },
  }));
  const client = new AmazonCreatorsClient(store, fetchFn, { retryDelayMultiplier: 0 });
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });

  const doctor = await client.runDoctorCheck(target);
  assert.equal(doctor.ok, true);
  assert.equal(doctor.oauthOk, true);
  assert.equal(doctor.catalogOk, true);
  assert.equal(doctor.sampleItemTitle, "Product B09B2SBHQK");
  store.close();
});

test("live contract regressions: getVariations omits invalid variationAttributes resource, parses variationDimensions objects, and config supports AMAZON_<REGION>_CREDENTIAL_ID", async () => {
  assert.ok(!(DEFAULT_VARIATION_RESOURCES as readonly string[]).includes("variationAttributes"));

  // Verify AMAZON_NA_CREDENTIAL_ID/SECRET take precedence cleanly
  process.env.AMAZON_NA_CREDENTIAL_ID = "ui-cred-id";
  process.env.AMAZON_NA_CREDENTIAL_SECRET = "ui-cred-secret";
  const naTarget = resolveTargetSite({ marketplace: "amazon.com", partnerTag: "example-20" });
  assert.equal(naTarget.clientId, "ui-cred-id");
  assert.equal(naTarget.clientSecret, "ui-cred-secret");
  delete process.env.AMAZON_NA_CREDENTIAL_ID;
  delete process.env.AMAZON_NA_CREDENTIAL_SECRET;

  const store = new CreatorsSqliteStore(":memory:");
  const { fetchFn } = makeMockFetch(() => ({
    variationsResult: {
      items: [rawItem("B08S35399Y")],
      variationSummary: {
        pageCount: 2,
        variationCount: 12,
        variationDimensions: [
          { displayName: "Color", name: "color_name", values: ["Black", "Cream"] },
          { displayName: "Size", name: "size_name", values: ["6 Set", "8 Set"] },
        ],
      },
    },
  }));
  const client = new AmazonCreatorsClient(store, fetchFn, { retryDelayMultiplier: 0 });
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });
  const res = await client.getVariations({ target, asin: "B08S35399Y" });
  assert.deepEqual(res.variationDimensions, ["Color", "Size"]);
  assert.equal(res.variationDimensionDetails.length, 2);
  assert.deepEqual(res.variationDimensionDetails[0]?.values, ["Black", "Cream"]);
  store.close();
});

test("built CLI rejects ambiguous purges, unknown commands and NaN flags & MCP exits on stdin EOF", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "pipe" });

  const dbPath = join(mkdtempSync(join(tmpdir(), "amz-cli-")), "state.sqlite");
  const cli = (...args: string[]) => spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "dist/cli.js", ...args, "--json"],
    { cwd: repoRoot, encoding: "utf8", env: {
      AMAZON_ENV_FILE: process.env.AMAZON_ENV_FILE,
      AMAZON_STATE_DB_PATH: dbPath,
    } }
  );

  const typo = cli("serach");
  assert.equal(typo.status, 1);
  assert.match(JSON.parse(typo.stderr).error, /Unknown subcommand/);
  assert.equal(existsSync(dbPath), false);
  for (const args of [["--site", "us-demo"], ["-s", "us-demo"], ["us-demo"], ["--asins", "B09B2SBHQK"]]) {
    const result = cli("cache:purge", ...args);
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stderr).error, /applies to all sites/);
    assert.equal(existsSync(dbPath), false);
  }
  const expired = cli("cache:purge", "--expired-only");
  assert.equal(expired.status, 0);
  assert.equal(JSON.parse(expired.stdout).mode, "expired-only");

  // CLI rejects non-integer --count instead of passing NaN
  const badCli = spawnSync(
    process.execPath,
    ["dist/cli.js", "search", "headphones", "--marketplace", "amazon.com", "--partner-tag", "tag-20", "--count", "abc", "--json"],
    { cwd: repoRoot, encoding: "utf8", env: { ...process.env, AMAZON_STATE_DB_PATH: dbPath } }
  );
  assert.equal(badCli.status, 1);
  assert.match(badCli.stderr, /Invalid integer for --count/);

  // MCP stdio smoke test + clean exit on stdin EOF
  const input = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "smoke", version: "0.0.1" },
      },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  ].join("\n") + "\n";

  const mcpRun = spawnSync(process.execPath, ["dist/mcp.js"], {
    cwd: repoRoot,
    input,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, AMAZON_STATE_DB_PATH: dbPath },
  });

  assert.equal(mcpRun.status, 0, `MCP exited with ${mcpRun.status}: ${mcpRun.stderr}`);
  const lines = mcpRun.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.ok(lines.length >= 2);
  const toolsMsg = lines.find((m) => m.id === 2) as { result?: { tools?: Array<{ name: string }> } };
  const toolNames = (toolsMsg?.result?.tools ?? []).map((t) => t.name);
  assert.deepEqual(toolNames.sort(), [
    "amazon_audit_asins",
    "amazon_doctor",
    "amazon_get_browse_nodes",
    "amazon_get_items",
    "amazon_get_variations",
    "amazon_list_sites",
    "amazon_search_items",
  ]);
});

test("env discovery finds cwd/.env when AMAZON_ENV_FILE is unset or empty, and respects explicit override", () => {
  const cwdDir = mkdtempSync(join(tmpdir(), "amz-cwd-env-"));
  const envFile = join(cwdDir, ".env");
  writeFileSync(envFile, "AMAZON_DEFAULT_SITE=cwd-site\n");

  const prev = process.env.AMAZON_ENV_FILE;
  try {
    delete process.env.AMAZON_ENV_FILE;
    assert.equal(resolveEnvFilePath(cwdDir), envFile);

    process.env.AMAZON_ENV_FILE = "";
    assert.equal(resolveEnvFilePath(cwdDir), envFile);

    process.env.AMAZON_ENV_FILE = join(cwdDir, "missing.env");
    assert.equal(resolveEnvFilePath(cwdDir), null);
  } finally {
    if (prev === undefined) delete process.env.AMAZON_ENV_FILE;
    else process.env.AMAZON_ENV_FILE = prev;
  }
});

test("auditor unescapes HTML &amp;tag=, ignores #fragment tags, scans .astro & legacy /o/ASIN/, detects shortlinks, and supports offline mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amz-html-"));
  writeFileSync(
    join(dir, "post.html"),
    [
      `<a href="https://www.amazon.com/dp/B0HTMLAMP1?linkCode=ogi&amp;tag=example-20">OK amp</a>`,
      `<a href="https://www.amazon.com/dp/B0FRAGTAG1#tag=example-20">Fragment tag</a>`,
      `<a href="https://smile.amazon.com/dp/B0SMILE001?tag=example-20">Deprecated smile</a>`,
      `<a href="https://www.amazon.com/o/ASIN/B0OASIN001?tag=example-20">Legacy path</a>`,
      `<a href="https://amzn.to/3xyzABC">Shortlink</a>`,
    ].join("\n")
  );
  writeFileSync(
    join(dir, "card.astro"),
    `<a href="https://www.amazon.com/dp/B0ASTRO001?tag=example-20">Astro</a>`
  );

  const stats = extractAsinsFromPathsWithStats([dir], { rootDir: dir });
  assert.equal(stats.occurrences.get("B0HTMLAMP1")?.[0]?.urlPartnerTag, "example-20");
  assert.equal(stats.occurrences.get("B0FRAGTAG1")?.[0]?.urlPartnerTag, null);
  assert.equal(stats.occurrences.get("B0SMILE001")?.[0]?.urlMarketplace, "smile.amazon.com");
  assert.equal(stats.occurrences.get("B0OASIN001")?.[0]?.urlPartnerTag, "example-20");
  assert.equal(stats.occurrences.get("B0ASTRO001")?.[0]?.urlPartnerTag, "example-20");
  assert.equal(stats.shortLinkCount, 1);
  assert.equal(stats.shortLinks[0]?.url, "https://amzn.to/3xyzABC");

  // Offline audit runs without credentials or AmazonCreatorsClient
  const targetCfg = resolveTargetSiteConfig({ marketplace: "amazon.com", partnerTag: "example-20" });
  const report = await runAsinAudit({
    target: targetCfg,
    scanPaths: [dir],
    rootDir: dir,
    offline: true,
    failOnWarnings: true,
    includeHealthy: false,
  });
  assert.equal(report.offline, true);
  assert.equal(report.apiBatchesExecuted, 0);
  assert.equal(report.uncheckedCount, 5);
  assert.equal(report.unverifiedShortLinkCount, 1);
  assert.equal(report.hasIssues, true); // failOnWarnings=true flags MISSING_TAG + WRONG_MARKETPLACE
  const htmlEntry = report.entries.find((e) => e.asin === "B0HTMLAMP1");
  assert.equal(htmlEntry, undefined); // clean (no warnings) omitted when includeHealthy=false
  const fragEntry = report.entries.find((e) => e.asin === "B0FRAGTAG1");
  assert.ok(fragEntry?.warnings.some((w) => w.code === "MISSING_TAG"));
  const smileEntry = report.entries.find((e) => e.asin === "B0SMILE001");
  assert.ok(smileEntry?.warnings.some((w) => w.code === "WRONG_MARKETPLACE"));
});

test("offersV2 surfaces violatesMAP & PRIME_EXCLUSIVE standardPrice, getVariations computes page price spread fallback & backfills cache", async () => {
  const store = new CreatorsSqliteStore(":memory:");
  const { fetchFn, seenBodies } = makeMockFetch((url) => {
    if (url.endsWith("/getVariations")) {
      return {
        variationsResult: {
          items: [
            {
              asin: "B0CHILD001",
              detailPageURL: "https://www.amazon.com/dp/B0CHILD001?tag=example-20",
              itemInfo: { title: { displayValue: "Child 1" } },
              offersV2: {
                listings: [
                  {
                    isBuyBoxWinner: true,
                    violatesMAP: true,
                    condition: { value: "New" },
                    availability: { type: "IN_STOCK" },
                    dealDetails: { accessType: "PRIME_EXCLUSIVE" },
                    price: {
                      money: { amount: 24.34, currency: "USD", displayAmount: "$24.34" },
                      savingBasis: {
                        money: { amount: 28.99, currency: "USD", displayAmount: "$28.99" },
                        savingBasisType: "LIST_PRICE",
                        savingBasisTypeLabel: "List Price:",
                      },
                    },
                  },
                  {
                    isBuyBoxWinner: false,
                    condition: { value: "New" },
                    availability: { type: "IN_STOCK" },
                    price: { money: { amount: 28.99, currency: "USD", displayAmount: "$28.99" } },
                  },
                ],
              },
            },
            {
              asin: "B0CHILD002",
              detailPageURL: "https://www.amazon.com/dp/B0CHILD002?tag=example-20",
              itemInfo: { title: { displayValue: "Child 2" } },
              offersV2: {
                listings: [
                  {
                    isBuyBoxWinner: true,
                    condition: { value: "New" },
                    availability: { type: "IN_STOCK" },
                    price: { money: { amount: 34.99, currency: "USD", displayAmount: "$34.99" } },
                  },
                ],
              },
            },
          ],
          variationSummary: {
            pageCount: 1,
            variationCount: 2,
            variationDimensions: [{ name: "size_name", displayName: "Size", values: ["S", "L"] }],
          },
        },
      };
    }
    return {
      searchResult: { totalResultCount: 0, items: [] },
    };
  });

  const client = new AmazonCreatorsClient(store, fetchFn, { retryDelayMultiplier: 0 });
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });

  const varRes = await client.getVariations({ target, asin: "B0PARENT01" });
  assert.equal(varRes.priceSpreadSource, "page_items");
  assert.equal(varRes.lowestPriceDisplay, "$24.34");
  assert.equal(varRes.highestPriceDisplay, "$34.99");
  assert.equal(varRes.items[0]?.violatesMAP, true);
  assert.equal(varRes.items[0]?.price?.savingBasisTypeLabel, "List Price:");
  assert.equal(varRes.items[0]?.standardPrice?.displayAmount, "$28.99");

  // Child variation was backfilled into per-item cache
  const cachedChild = await client.getItems({ target, asins: ["B0CHILD001"] });
  assert.equal(cachedChild.cacheHits, 1);
  assert.equal(cachedChild.apiBatchesExecuted, 0);

  // Extended search filters forwarded to payload
  await client.searchItems({
    target,
    keywords: "cubes",
    browseNodeId: "283155",
    brand: "Bagail",
    merchant: "Amazon",
    minReviewsRating: 4,
    minSavingPercent: 15,
    deliveryFlags: ["Prime", "FreeShipping"],
  });
  const searchBody = seenBodies.at(-1)?.body;
  assert.equal(searchBody?.browseNodeId, "283155");
  assert.equal(searchBody?.brand, "Bagail");
  assert.equal(searchBody?.merchant, "Amazon");
  assert.equal(searchBody?.minReviewsRating, 4);
  assert.equal(searchBody?.minSavingPercent, 15);
  assert.deepEqual(searchBody?.deliveryFlags, ["Prime", "FreeShipping"]);
  store.close();
});

test("OAuth retries transient 503, deduplicates concurrent fetches, avoids redundant mint after 401+503, and uses short 404 cache TTL", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "amz-oauth-")), "state.sqlite");
  const store = new CreatorsSqliteStore(dbPath);
  let oauthCalls = 0;
  let catalogCalls = 0;

  const fetchFn = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/auth/o2/token")) {
      oauthCalls++;
      if (oauthCalls === 1) {
        return new Response("Temporary outage", { status: 503 });
      }
      return new Response(
        JSON.stringify({ access_token: `tok-${oauthCalls}`, expires_in: 3600 }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    catalogCalls++;
    if (url.endsWith("/searchItems")) {
      return new Response(JSON.stringify({ type: "ResourceNotFoundException", message: "No matches" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (catalogCalls === 1) return new Response("Unauthorized", { status: 401 });
    if (catalogCalls === 2) return new Response("Service Unavailable", { status: 503 });
    return new Response(JSON.stringify({ itemsResult: { items: [rawItem("B09B2SBHQK")] } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const client = new AmazonCreatorsClient(store, fetchFn, { retryDelayMultiplier: 0 });
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });

  // Concurrent getAccessToken calls share 1 in-flight retry sequence (503 -> 200 => 2 HTTP calls total)
  const [t1, t2] = await Promise.all([client.getAccessToken(target), client.getAccessToken(target)]);
  assert.equal(t1, t2);
  assert.equal(oauthCalls, 2);

  // 401 -> refreshes token once (oauthCalls=3) -> 503 -> retries WITHOUT re-minting token (oauthCalls stays 3) -> 200
  const itemRes = await client.getItems({ target, asins: ["B09B2SBHQK"] });
  assert.equal(itemRes.returnedCount, 1);
  assert.equal(oauthCalls, 3);

  // 404 searchItems is cached with short NOT_FOUND_CACHE_TTL_MS (15m, not 23h)
  const emptySearch = await client.searchItems({ target, keywords: "nothing-here" });
  assert.equal(emptySearch.totalResultCount, 0);
  store.close();

  const inspectDb = new DatabaseSync(dbPath);
  const row = inspectDb
    .prepare("SELECT fetched_at_ms, expires_at_ms FROM api_cache WHERE operation = 'searchItems' LIMIT 1")
    .get() as { fetched_at_ms: number; expires_at_ms: number };
  inspectDb.close();
  assert.equal(row.expires_at_ms - row.fetched_at_ms, NOT_FOUND_CACHE_TTL_MS);
});

test("CLI rejects misplaced subcommand flags, supports cache:stats & offline audit without credentials, and scripts/client-config.mjs works from repo", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "pipe" });

  const workDir = mkdtempSync(join(tmpdir(), "amz-cli-extra-"));
  const dbPath = join(workDir, "state.sqlite");
  const env = {
    PATH: process.env.PATH,
    AMAZON_ENV_FILE: join(workDir, "none.env"),
    AMAZON_STATE_DB_PATH: dbPath,
    AMAZON_SITES_JSON: JSON.stringify({ demo: { marketplace: "amazon.com", partnerTag: "demo-20" } }),
  };

  // Misplaced flag on items fails before creating SQLite DB
  const badFlag = spawnSync(
    process.execPath,
    ["dist/cli.js", "items", "B09B2SBHQK", "--count", "5", "--json"],
    { cwd: repoRoot, encoding: "utf8", env }
  );
  assert.equal(badFlag.status, 1);
  assert.match(JSON.parse(badFlag.stderr).error, /Unsupported option\(s\) for 'items'/);
  assert.equal(existsSync(dbPath), false);

  // cache:stats works cleanly when DB does not exist yet
  const stats = spawnSync(process.execPath, ["dist/cli.js", "cache:stats", "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
    env,
  });
  assert.equal(stats.status, 0);
  const statsJson = JSON.parse(stats.stdout);
  assert.equal(statsJson.exists, false);
  assert.equal(statsJson.totalEntries, 0);
  assert.equal(existsSync(dbPath), false);

  // Offline audit with --fail-on-warnings exits 2 without any LwA credentials
  const md = join(workDir, "post.md");
  writeFileSync(md, "Untagged: https://www.amazon.com/dp/B09B2SBHQK");
  const offlineAudit = spawnSync(
    process.execPath,
    ["dist/cli.js", "audit", "--scan", md, "--site", "demo", "--offline", "--fail-on-warnings", "--json"],
    { cwd: repoRoot, encoding: "utf8", env }
  );
  assert.equal(offlineAudit.status, 2);
  const auditJson = JSON.parse(offlineAudit.stdout);
  assert.equal(auditJson.offline, true);
  assert.equal(auditJson.warningCount, 1);

  // scripts/client-config.mjs works directly from repo checkout
  const cfg = spawnSync(process.execPath, ["scripts/client-config.mjs", "stdio"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(cfg.status, 0, cfg.stderr);
  assert.ok(JSON.parse(cfg.stdout).mcpServers["amazon-creators-kit"].args[0].endsWith("dist/mcp.js"));
});
