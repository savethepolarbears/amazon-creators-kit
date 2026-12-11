import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Isolate config from any developer .env before importing src modules.
process.env.AMAZON_ENV_FILE = join(tmpdir(), "amazon-creators-kit-nonexistent.env");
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

const { resolveTargetSite, REGION_AUTH_SPECS } = await import("../src/core/config.js");
const { CreatorsSqliteStore } = await import("../src/core/sqlite-store.js");
const { AmazonCreatorsClient } = await import("../src/core/creators-client.js");
const { extractAsinsFromPaths } = await import("../src/core/auditor.js");

function rawItem(asin: string, inStock = true) {
  return {
    asin,
    detailPageURL: `https://www.amazon.com/dp/${asin}?tag=example-20&linkCode=ogi&th=1&psc=1&language=en_US`,
    images: { primary: { large: { url: "https://m.media-amazon.com/images/I/x.jpg" } } },
    itemInfo: {
      title: { displayValue: `Product ${asin}` },
      byLineInfo: { brand: { displayValue: "Acme" } },
      features: { displayValues: ["feature one"] },
      externalIds: { eans: { displayValues: ["0123456789"] } },
    },
    offersV2: {
      listings: [
        {
          isBuyBoxWinner: true,
          condition: { value: "New" },
          merchantInfo: { name: "Amazon.com" },
          availability: { type: inStock ? "IN_STOCK" : "OUT_OF_STOCK", message: inStock ? undefined : "Currently unavailable" },
          price: { money: { amount: 12.99, currency: "USD", displayAmount: "$12.99" } },
        },
      ],
    },
  };
}

function mockFetch(catalogHandler: (url: string, body: any) => any) {
  let getItemsCalls = 0;
  const fetchFn = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.includes("/auth/o2/token")) {
      return new Response(JSON.stringify({ access_token: "tok-123", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.endsWith("/getItems")) getItemsCalls++;
    const payload = catalogHandler(url, body);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchFn, getGetItemsCalls: () => getItemsCalls };
}

test("region routing: DE marketplace defaults to EU v3.2 endpoint; credentialRegion overrides", () => {
  const de = resolveTargetSite({ marketplace: "www.amazon.de", partnerTag: "examplede-21" });
  assert.equal(de.region, "EU");
  assert.equal(de.version, "3.2");
  assert.equal(de.tokenEndpoint, REGION_AUTH_SPECS.EU.tokenEndpoint);
  assert.equal(de.clientId, "eu-client-id");

  const us = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });
  assert.equal(us.version, "3.1");
  assert.equal(us.tokenEndpoint, "https://api.amazon.com/auth/o2/token");

  // Official docs: credentials work globally — an NA-issued credential may be
  // used for a DE call when the site opts into credentialRegion.
  const deViaNa = resolveTargetSite({
    marketplace: "www.amazon.de",
    partnerTag: "examplede-21",
    region: "NA",
  });
  assert.equal(deViaNa.region, "NA");
  assert.equal(deViaNa.clientId, "na-client-id");
});

test("getItems auto-chunks 25 ASINs into 3 batches of 10 and normalizes offersV2", async () => {
  const store = new CreatorsSqliteStore(":memory:");
  const asins = Array.from({ length: 25 }, (_, i) => `B0${String(i).padStart(8, "0")}X`.slice(0, 10));
  const { fetchFn, getGetItemsCalls } = mockFetch((_url, body) => ({
    itemsResult: { items: (body.itemIds as string[]).map((a) => rawItem(a)) },
    errors: [],
  }));
  const client = new AmazonCreatorsClient(store, fetchFn);
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });

  const res = await client.getItems({ target, asins });
  assert.equal(res.requestedCount, 25);
  assert.equal(res.returnedCount, 25);
  assert.equal(res.apiBatchesExecuted, 3);
  assert.equal(getGetItemsCalls(), 3);
  assert.equal(res.cacheHits, 0);

  const first = res.items[0]!;
  assert.equal(first.asin, asins[0]);
  assert.equal(first.price?.displayAmount, "$12.99");
  assert.equal(first.availability.inStock, true);
  assert.match(first.priceTimestampLabel, /Amazon price as of \d{2} \w{3} \d{4}/);
  assert.match(first.associatesDisclaimer, /subject to change/);
  assert.equal(first.linkRel, "nofollow sponsored noopener");
  assert.match(first.detailPageURL, /tag=example-20/);

  // Second call is served entirely from the 23h SQLite cache.
  const res2 = await client.getItems({ target, asins });
  assert.equal(res2.apiBatchesExecuted, 0);
  assert.equal(res2.cacheHits, 25);
  assert.equal(res2.items[0]?.fromCache, true);
  store.close();
});

test("getItems surfaces sibling errors for omitted/dead ASINs instead of failing", async () => {
  const store = new CreatorsSqliteStore(":memory:");
  const { fetchFn } = mockFetch((_url, body) => {
    const ids = body.itemIds as string[];
    return {
      itemsResult: { items: ids.slice(0, 1).map((a) => rawItem(a)) },
      errors: [{ code: "ItemNotAccessible", message: `ASIN ${ids[1]} is not accessible` }],
    };
  });
  const client = new AmazonCreatorsClient(store, fetchFn);
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });

  const res = await client.getItems({ target, asins: ["B09B2SBHQK", "B09B8V1LZ3"] });
  assert.equal(res.returnedCount, 1);
  assert.ok(res.errors.some((e) => e.code === "ItemNotAccessible" && e.asin === "B09B8V1LZ3"));
  store.close();
});

test("all-digit book ISBN ASINs stay strings", async () => {
  const store = new CreatorsSqliteStore(":memory:");
  const { fetchFn } = mockFetch((_url, body) => ({
    itemsResult: { items: (body.itemIds as string[]).map((a) => rawItem(a)) },
    errors: [],
  }));
  const client = new AmazonCreatorsClient(store, fetchFn);
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });
  const res = await client.getItems({ target, asins: ["0123456789"] });
  assert.equal(res.items[0]?.asin, "0123456789");
  assert.equal(typeof res.items[0]?.asin, "string");
  store.close();
});

test("auditor extraction finds /dp/ links and asin attributes with line numbers", () => {
  const dir = mkdtempSync(join(tmpdir(), "amz-audit-"));
  const file = join(dir, "post.md");
  writeFileSync(
    file,
    [
      "# Post",
      "Buy it: https://www.amazon.com/dp/B09B2SBHQK?tag=example-20",
      '<div data-asin="B09B8V1LZ3"></div>',
      "no product here",
    ].join("\n")
  );
  const found = extractAsinsFromPaths([file]);
  assert.deepEqual(Array.from(found.keys()).sort(), ["B09B2SBHQK", "B09B8V1LZ3"]);
  assert.equal(found.get("B09B2SBHQK")?.[0]?.line, 2);
  assert.equal(found.get("B09B8V1LZ3")?.[0]?.line, 3);
});

test("invalid ASIN formats are reported, not sent to the API", async () => {
  const store = new CreatorsSqliteStore(":memory:");
  const { fetchFn, getGetItemsCalls } = mockFetch(() => ({ itemsResult: { items: [] }, errors: [] }));
  const client = new AmazonCreatorsClient(store, fetchFn);
  const target = resolveTargetSite({ marketplace: "www.amazon.com", partnerTag: "example-20" });
  const res = await client.getItems({ target, asins: ["short", "B09B2SBHQK"] });
  assert.ok(res.errors.some((e) => e.code === "InvalidAsinFormat"));
  assert.equal(getGetItemsCalls(), 1); // only the valid ASIN was sent
  store.close();
});
