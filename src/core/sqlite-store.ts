import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { CreatorsRegion } from "./config.js";
import { resolveStateDbPath } from "./config.js";

// 23-hour hard ceiling keeps stored prices, availability, and image URLs inside Amazon's 24h limit
export const CACHE_TTL_MS = 23 * 60 * 60 * 1000;
// Shorter negative-cache window for 404/empty responses so transient catalog gaps clear quickly
export const NOT_FOUND_CACHE_TTL_MS = 15 * 60 * 1000;
// Refresh 1-hour LwA tokens 5 minutes early to tolerate clock skew across processes
const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export interface CachedPayloadRecord<TPayload> {
  payload: TPayload;
  fetchedAtMs: number;
  expiresAtMs: number;
}

export interface CacheStats {
  totalEntries: number;
  expiredEntries: number;
  activeTokens: number;
}

export function hashClientId(clientId: string): string {
  return createHash("sha256").update(clientId).digest("hex");
}

export class CreatorsSqliteStore {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private closed = false;

  private readonly stmtGetToken: StatementSync;
  private readonly stmtSaveToken: StatementSync;
  private readonly stmtDeleteTokenByClient: StatementSync;
  private readonly stmtDeleteTokenByRegion: StatementSync;
  private readonly stmtGetRateLimit: StatementSync;
  private readonly stmtUpsertRateLimit: StatementSync;
  private readonly stmtPenalizeRateLimit: StatementSync;
  private readonly stmtGetCache: StatementSync;
  private readonly stmtSetCache: StatementSync;
  private readonly stmtPurgeExpiredCache: StatementSync;
  private readonly stmtPurgeAllCache: StatementSync;
  private readonly stmtCountCache: StatementSync;
  private readonly stmtCountExpiredCache: StatementSync;
  private readonly stmtCountActiveTokens: StatementSync;

  constructor(dbPath: string = resolveStateDbPath()) {
    this.dbPath = dbPath;
    const dir = dirname(dbPath);
    if (dbPath !== ":memory:" && !existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    this.db = new DatabaseSync(dbPath, { timeout: 5000 });

    // busy_timeout MUST execute before journal_mode=WAL so concurrent cold opens wait instead of throwing SQLITE_BUSY
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        region TEXT NOT NULL,
        client_id_hash TEXT NOT NULL,
        access_token TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (region, client_id_hash)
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

    this.migrateLegacyOAuthTokensTable();

    // Harden permissions AFTER WAL creation and initial schema writes so -wal and -shm get 0600 too
    this.hardenFilePermissions();

    // Compile prepared statements once to avoid per-item recompilation overhead
    this.stmtGetToken = this.db.prepare(
      `SELECT access_token, expires_at_ms
       FROM oauth_tokens
       WHERE region = ? AND client_id_hash = ?`
    );
    this.stmtSaveToken = this.db.prepare(
      `INSERT INTO oauth_tokens (region, client_id_hash, access_token, expires_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(region, client_id_hash) DO UPDATE SET
         access_token = excluded.access_token,
         expires_at_ms = excluded.expires_at_ms,
         updated_at_ms = excluded.updated_at_ms`
    );
    this.stmtDeleteTokenByClient = this.db.prepare(
      "DELETE FROM oauth_tokens WHERE region = ? AND client_id_hash = ?"
    );
    this.stmtDeleteTokenByRegion = this.db.prepare(
      "DELETE FROM oauth_tokens WHERE region = ?"
    );
    this.stmtGetRateLimit = this.db.prepare(
      "SELECT next_allowed_ms FROM rate_limits WHERE bucket_key = ?"
    );
    this.stmtUpsertRateLimit = this.db.prepare(
      `INSERT INTO rate_limits (bucket_key, next_allowed_ms)
       VALUES (?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET next_allowed_ms = excluded.next_allowed_ms`
    );
    this.stmtPenalizeRateLimit = this.db.prepare(
      `INSERT INTO rate_limits (bucket_key, next_allowed_ms)
       VALUES (?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         next_allowed_ms = MAX(rate_limits.next_allowed_ms, excluded.next_allowed_ms)`
    );
    this.stmtGetCache = this.db.prepare(
      `SELECT payload_json, fetched_at_ms, expires_at_ms
       FROM api_cache
       WHERE cache_key = ?`
    );
    this.stmtSetCache = this.db.prepare(
      `INSERT INTO api_cache (
         cache_key, operation, marketplace, partner_tag, asin, payload_json, fetched_at_ms, expires_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         fetched_at_ms = excluded.fetched_at_ms,
         expires_at_ms = excluded.expires_at_ms`
    );
    this.stmtPurgeExpiredCache = this.db.prepare(
      "DELETE FROM api_cache WHERE expires_at_ms <= ?"
    );
    this.stmtPurgeAllCache = this.db.prepare("DELETE FROM api_cache");
    this.stmtCountCache = this.db.prepare("SELECT COUNT(*) AS cnt FROM api_cache");
    this.stmtCountExpiredCache = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM api_cache WHERE expires_at_ms <= ?"
    );
    this.stmtCountActiveTokens = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM oauth_tokens WHERE expires_at_ms > ?"
    );

    // Purge expired rows once on startup so >23h records are physically removed from disk
    // without causing write-lock contention inside read paths.
    this.purgeExpiredCache();
  }

  private rollbackQuietly(): void {
    try {
      this.db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors if SQLite already ended the transaction
    }
  }

  private migrateLegacyOAuthTokensTable(): void {
    const columns = this.db.prepare("PRAGMA table_info(oauth_tokens)").all() as Array<{
      name: string;
      pk: number;
    }>;
    const clientHashCol = columns.find((c) => c.name === "client_id_hash");
    if (!clientHashCol || clientHashCol.pk > 0) return;

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db.exec(`
        CREATE TABLE oauth_tokens_v2 (
          region TEXT NOT NULL,
          client_id_hash TEXT NOT NULL,
          access_token TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (region, client_id_hash)
        );
        INSERT OR REPLACE INTO oauth_tokens_v2 (region, client_id_hash, access_token, expires_at_ms, updated_at_ms)
        SELECT region, client_id_hash, access_token, expires_at_ms, updated_at_ms FROM oauth_tokens;
        DROP TABLE oauth_tokens;
        ALTER TABLE oauth_tokens_v2 RENAME TO oauth_tokens;
      `);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
  }

  private hardenFilePermissions(): void {
    if (this.dbPath === ":memory:") return;
    for (const filePath of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      if (!existsSync(filePath)) continue;
      try {
        chmodSync(filePath, 0o600);
      } catch {
        // Ignore chmod restrictions on non-POSIX mounts
      }
    }
  }

  getValidToken(region: CreatorsRegion, clientId: string, nowMs: number = Date.now()): string | null {
    const row = this.stmtGetToken.get(region, hashClientId(clientId)) as
      | { access_token: string; expires_at_ms: number }
      | undefined;

    if (!row) return null;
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
    const clientHash = hashClientId(clientId);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.stmtSaveToken.run(region, clientHash, accessToken, expiresAtMs, nowMs);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }

    // Ensure freshly created -wal/-shm sidecars carrying plaintext OAuth tokens are mode 0600
    this.hardenFilePermissions();
  }

  invalidateToken(region: CreatorsRegion, clientId?: string): void {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      if (clientId) {
        this.stmtDeleteTokenByClient.run(region, hashClientId(clientId));
      } else {
        this.stmtDeleteTokenByRegion.run(region);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.rollbackQuietly();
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
      const row = this.stmtGetRateLimit.get(bucketKey) as { next_allowed_ms: number } | undefined;

      const currentNext = row?.next_allowed_ms ?? nowMs;
      scheduledMs = Math.max(nowMs, currentNext);
      const updatedNext = scheduledMs + minIntervalMs;

      this.stmtUpsertRateLimit.run(bucketKey, updatedNext);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.rollbackQuietly();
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
      this.stmtPenalizeRateLimit.run(bucketKey, targetMs);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
  }

  getCached<TPayload>(cacheKey: string, nowMs: number = Date.now()): CachedPayloadRecord<TPayload> | null {
    const row = this.stmtGetCache.get(cacheKey) as
      | { payload_json: string; fetched_at_ms: number; expires_at_ms: number }
      | undefined;

    if (!row) return null;
    if (row.expires_at_ms <= nowMs) return null;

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
      this.stmtSetCache.run(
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
      this.rollbackQuietly();
      throw err;
    }
  }

  purgeExpiredCache(nowMs: number = Date.now()): number {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const res = this.stmtPurgeExpiredCache.run(nowMs);
      this.db.exec("COMMIT;");
      return Number(res.changes);
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
  }

  purgeAllCache(): number {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const res = this.stmtPurgeAllCache.run();
      this.db.exec("COMMIT;");
      return Number(res.changes);
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
  }

  getCacheStats(nowMs: number = Date.now()): CacheStats {
    const totalRow = this.stmtCountCache.get() as { cnt: number };
    const expiredRow = this.stmtCountExpiredCache.get(nowMs) as { cnt: number };
    const tokenRow = this.stmtCountActiveTokens.get(nowMs + TOKEN_EXPIRY_BUFFER_MS) as { cnt: number };
    return {
      totalEntries: Number(totalRow.cnt),
      expiredEntries: Number(expiredRow.cnt),
      activeTokens: Number(tokenRow.cnt),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    } catch {
      // Best-effort WAL checkpoint on teardown
    }
    this.db.close();
  }
}
