import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { CreatorsRegion } from "./config.js";
import { resolveStateDbPath } from "./config.js";

// 23-hour hard ceiling keeps stored prices, availability, and image URLs inside Amazon's 24h limit
export const CACHE_TTL_MS = 23 * 60 * 60 * 1000;
// Refresh 1-hour LwA tokens 5 minutes early to tolerate clock skew across processes
const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export interface CachedPayloadRecord<TPayload> {
  payload: TPayload;
  fetchedAtMs: number;
  expiresAtMs: number;
}

export class CreatorsSqliteStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = resolveStateDbPath()) {
    const dir = dirname(dbPath);
    if (dbPath !== ":memory:" && !existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    this.db = new DatabaseSync(dbPath, { timeout: 5000 });

    if (dbPath !== ":memory:" && existsSync(dbPath)) {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // Ignore chmod restrictions on non-POSIX mounts
      }
    }

    // busy_timeout MUST execute before journal_mode=WAL so concurrent cold opens wait instead of throwing SQLITE_BUSY
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        region TEXT PRIMARY KEY,
        client_id_hash TEXT NOT NULL,
        access_token TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rate_limits (
        bucket_key TEXT PRIMARY KEY,
        next_allowed_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_cache (
        cache_key TEXT PRIMARY KEY,
        operation TEXT NOT NULL,
        marketplace TEXT NOT NULL,
        partner_tag TEXT NOT NULL,
        asin TEXT,
        payload_json TEXT NOT NULL,
        fetched_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_api_cache_expires ON api_cache(expires_at_ms);
    `);
  }

  private hashClientId(clientId: string): string {
    return createHash("sha256").update(clientId).digest("hex");
  }

  getValidToken(region: CreatorsRegion, clientId: string, nowMs: number = Date.now()): string | null {
    const stmt = this.db.prepare(
      `SELECT access_token, client_id_hash, expires_at_ms
       FROM oauth_tokens
       WHERE region = ?`
    );
    const row = stmt.get(region) as
      | { access_token: string; client_id_hash: string; expires_at_ms: number }
      | undefined;

    if (!row) return null;
    if (row.client_id_hash !== this.hashClientId(clientId)) return null;
    if (row.expires_at_ms - TOKEN_EXPIRY_BUFFER_MS <= nowMs) return null;

    return row.access_token;
  }

  saveToken(
    region: CreatorsRegion,
    clientId: string,
    accessToken: string,
    expiresInSeconds: number,
    nowMs: number = Date.now()
  ): void {
    const expiresAtMs = nowMs + Math.max(60, expiresInSeconds) * 1000;
    const clientHash = this.hashClientId(clientId);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO oauth_tokens (region, client_id_hash, access_token, expires_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(region) DO UPDATE SET
             client_id_hash = excluded.client_id_hash,
             access_token = excluded.access_token,
             expires_at_ms = excluded.expires_at_ms,
             updated_at_ms = excluded.updated_at_ms`
        )
        .run(region, clientHash, accessToken, expiresAtMs, nowMs);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  invalidateToken(region: CreatorsRegion): void {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db.prepare("DELETE FROM oauth_tokens WHERE region = ?").run(region);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  /**
   * Reserves the next paced execution timestamp across all CLI/MCP processes inside a short
   * BEGIN IMMEDIATE transaction, releasing the lock before awaiting any delay.
   */
  async acquireRateLimitSlot(bucketKey: string, tpsLimit: number): Promise<void> {
    const minIntervalMs = Math.ceil(1000 / Math.max(0.1, tpsLimit));
    const nowMs = Date.now();
    let scheduledMs = nowMs;

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db
        .prepare("SELECT next_allowed_ms FROM rate_limits WHERE bucket_key = ?")
        .get(bucketKey) as { next_allowed_ms: number } | undefined;

      const currentNext = row?.next_allowed_ms ?? nowMs;
      scheduledMs = Math.max(nowMs, currentNext);
      const updatedNext = scheduledMs + minIntervalMs;

      this.db
        .prepare(
          `INSERT INTO rate_limits (bucket_key, next_allowed_ms)
           VALUES (?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET next_allowed_ms = excluded.next_allowed_ms`
        )
        .run(bucketKey, updatedNext);

      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    const waitMs = scheduledMs - Date.now();
    if (waitMs > 0) {
      await delay(waitMs);
    }
  }

  penalizeRateLimit(bucketKey: string, backoffMs: number): void {
    const targetMs = Date.now() + backoffMs;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO rate_limits (bucket_key, next_allowed_ms)
           VALUES (?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET
             next_allowed_ms = MAX(rate_limits.next_allowed_ms, excluded.next_allowed_ms)`
        )
        .run(bucketKey, targetMs);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  getCached<TPayload>(cacheKey: string, nowMs: number = Date.now()): CachedPayloadRecord<TPayload> | null {
    const row = this.db
      .prepare(
        `SELECT payload_json, fetched_at_ms, expires_at_ms
         FROM api_cache
         WHERE cache_key = ?`
      )
      .get(cacheKey) as
      | { payload_json: string; fetched_at_ms: number; expires_at_ms: number }
      | undefined;

    if (!row) return null;

    if (row.expires_at_ms <= nowMs) {
      this.purgeExpiredCache(nowMs);
      return null;
    }

    return {
      payload: JSON.parse(row.payload_json) as TPayload,
      fetchedAtMs: row.fetched_at_ms,
      expiresAtMs: row.expires_at_ms,
    };
  }

  setCached(params: {
    cacheKey: string;
    operation: string;
    marketplace: string;
    partnerTag: string;
    asin?: string;
    payload: unknown;
    fetchedAtMs?: number;
    ttlMs?: number;
  }): void {
    const fetchedAtMs = params.fetchedAtMs ?? Date.now();
    const ttlMs = Math.min(params.ttlMs ?? CACHE_TTL_MS, CACHE_TTL_MS);
    const expiresAtMs = fetchedAtMs + ttlMs;
    const serialized = JSON.stringify(params.payload);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO api_cache (
             cache_key, operation, marketplace, partner_tag, asin, payload_json, fetched_at_ms, expires_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET
             payload_json = excluded.payload_json,
             fetched_at_ms = excluded.fetched_at_ms,
             expires_at_ms = excluded.expires_at_ms`
        )
        .run(
          params.cacheKey,
          params.operation,
          params.marketplace,
          params.partnerTag,
          params.asin ?? null,
          serialized,
          fetchedAtMs,
          expiresAtMs
        );
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  purgeExpiredCache(nowMs: number = Date.now()): number {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const res = this.db.prepare("DELETE FROM api_cache WHERE expires_at_ms <= ?").run(nowMs);
      this.db.exec("COMMIT;");
      return Number(res.changes);
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}
