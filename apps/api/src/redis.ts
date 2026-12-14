import { Redis } from 'ioredis';

export interface CachedIdempotencyRecord {
  event_id: string;
  status: string;
  payload_hash: string;
  received_at: string;
}

export interface IdempotencyStore {
  /**
   * Acquires an atomic duplicate-suppression lock using Redis `SET key value EX ttl NX`.
   * Returns true if this caller acquired the lock, false if another request is in-flight.
   */
  acquireLock(idempotencyKey: string, ttlSeconds: number): Promise<boolean>;
  releaseLock(idempotencyKey: string): Promise<void>;
  getCachedRecord(idempotencyKey: string): Promise<CachedIdempotencyRecord | null>;
  setCachedRecord(
    idempotencyKey: string,
    record: CachedIdempotencyRecord,
    ttlSeconds: number
  ): Promise<void>;
  clearAll(): Promise<void>;
  ping(): Promise<{ ok: boolean; latencyMs: number; error?: string }>;
  close(): Promise<void>;
}

export function createRedisClient(): Redis {
  const host = process.env['REDIS_HOST'] ?? '127.0.0.1';
  const port = Number(process.env['REDIS_PORT'] ?? 6379);
  const password = process.env['REDIS_PASSWORD'] || undefined;

  return new Redis({
    host,
    port: Number.isFinite(port) ? port : 6379,
    password,
    maxRetriesPerRequest: null,
    lazyConnect: true,
  });
}

export class RedisIdempotencyStore implements IdempotencyStore {
  private readonly redis: Redis;
  private readonly keyPrefix: string;

  constructor(redis: Redis, keyPrefix = 'resilix:idemp') {
    this.redis = redis;
    this.keyPrefix = keyPrefix;
  }

  private lockKey(idempotencyKey: string): string {
    return `${this.keyPrefix}:lock:${idempotencyKey}`;
  }

  private recordKey(idempotencyKey: string): string {
    return `${this.keyPrefix}:record:${idempotencyKey}`;
  }

  async acquireLock(idempotencyKey: string, ttlSeconds: number): Promise<boolean> {
    const result = await this.redis.set(
      this.lockKey(idempotencyKey),
      '1',
      'EX',
      ttlSeconds,
      'NX'
    );
    return result === 'OK';
  }

  async releaseLock(idempotencyKey: string): Promise<void> {
    await this.redis.del(this.lockKey(idempotencyKey));
  }

  async getCachedRecord(idempotencyKey: string): Promise<CachedIdempotencyRecord | null> {
    const raw = await this.redis.get(this.recordKey(idempotencyKey));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as CachedIdempotencyRecord;
    } catch {
      return null;
    }
  }

  async setCachedRecord(
    idempotencyKey: string,
    record: CachedIdempotencyRecord,
    ttlSeconds: number
  ): Promise<void> {
    await this.redis.set(
      this.recordKey(idempotencyKey),
      JSON.stringify(record),
      'EX',
      ttlSeconds
    );
  }

  async clearAll(): Promise<void> {
    let cursor = '0';
    const matchPattern = `${this.keyPrefix}:*`;
    do {
      const [nextCursor, keys] = await this.redis.scan(
        cursor,
        'MATCH',
        matchPattern,
        'COUNT',
        200
      );
      cursor = nextCursor;
      if (keys.length > 0) {
        await this.redis.del(...keys);
      }
    } while (cursor !== '0');
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const start = Date.now();
    try {
      const pong = await this.redis.ping();
      return { ok: pong === 'PONG', latencyMs: Date.now() - start };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: error instanceof Error ? error.message : 'Redis PING failed',
      };
    }
  }

  async close(): Promise<void> {
    if (this.redis.status !== 'end') {
      await this.redis.quit();
    }
  }
}
