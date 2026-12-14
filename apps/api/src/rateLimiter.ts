import crypto from 'node:crypto';
import type { Redis } from 'ioredis';

export interface RateLimitConfig {
  /** Maximum requests allowed within the sliding window */
  limit: number;
  /** Sliding window length in milliseconds */
  windowMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtEpochSec: number;
  retryAfterSeconds: number;
  windowMs: number;
}

export interface SlidingWindowRateLimiter {
  consume(clientKey: string): Promise<RateLimitDecision>;
  getConfig(): RateLimitConfig;
}

const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

local window_start = now - window_ms
redis.call('ZREMRANGEBYSCORE', key, '-inf', window_start)
local current = redis.call('ZCARD', key)

if current < limit then
  redis.call('ZADD', key, now, member)
  redis.call('PEXPIRE', key, window_ms)
  local remaining = limit - current - 1
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local reset_ms = now + window_ms
  if #oldest >= 2 then
    reset_ms = tonumber(oldest[2]) + window_ms
  end
  return {1, remaining, reset_ms}
else
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local reset_ms = now + window_ms
  if #oldest >= 2 then
    reset_ms = tonumber(oldest[2]) + window_ms
  end
  redis.call('PEXPIRE', key, window_ms)
  return {0, 0, reset_ms}
end
`;

/**
 * Atomic Redis Sorted-Set sliding-window rate limiter.
 * Prevents fixed-window boundary bursts and computes accurate Retry-After headers.
 */
export class RedisSlidingWindowRateLimiter implements SlidingWindowRateLimiter {
  private readonly redis: Redis;
  private readonly config: RateLimitConfig;
  private readonly keyPrefix: string;

  constructor(
    redis: Redis,
    config: RateLimitConfig = {
      limit: Number(process.env['RATE_LIMIT_MAX'] ?? 120),
      windowMs: Number(process.env['RATE_LIMIT_WINDOW_MS'] ?? 60_000),
    },
    keyPrefix = 'resilix:ratelimit'
  ) {
    this.redis = redis;
    this.config = {
      limit: Number.isFinite(config.limit) && config.limit > 0 ? config.limit : 120,
      windowMs:
        Number.isFinite(config.windowMs) && config.windowMs >= 1000 ? config.windowMs : 60_000,
    };
    this.keyPrefix = keyPrefix;
  }

  getConfig(): RateLimitConfig {
    return this.config;
  }

  async consume(clientKey: string): Promise<RateLimitDecision> {
    const now = Date.now();
    const key = `${this.keyPrefix}:${clientKey}`;
    const member = `${now}:${crypto.randomBytes(6).toString('hex')}`;

    const result = (await this.redis.eval(
      SLIDING_WINDOW_LUA,
      1,
      key,
      String(now),
      String(this.config.windowMs),
      String(this.config.limit),
      member
    )) as [number, number, number];

    const allowed = Number(result[0]) === 1;
    const remaining = Math.max(0, Number(result[1]));
    const resetMs = Number(result[2]);
    const retryAfterSeconds = allowed
      ? 0
      : Math.max(1, Math.ceil((resetMs - now) / 1000));

    return {
      allowed,
      limit: this.config.limit,
      remaining,
      resetAtEpochSec: Math.ceil(resetMs / 1000),
      retryAfterSeconds,
      windowMs: this.config.windowMs,
    };
  }
}

/**
 * Exact sliding-window rate limiter in memory for deterministic Vitest tests
 * and single-process embedded preview runtime.
 */
export class InMemorySlidingWindowRateLimiter implements SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly config: RateLimitConfig;
  private readonly nowFn: () => number;

  constructor(
    config: RateLimitConfig = {
      limit: Number(process.env['RATE_LIMIT_MAX'] ?? 120),
      windowMs: Number(process.env['RATE_LIMIT_WINDOW_MS'] ?? 60_000),
    },
    nowFn: () => number = () => Date.now()
  ) {
    this.config = {
      limit: Number.isFinite(config.limit) && config.limit > 0 ? config.limit : 120,
      windowMs:
        Number.isFinite(config.windowMs) && config.windowMs >= 1000 ? config.windowMs : 60_000,
    };
    this.nowFn = nowFn;
  }

  getConfig(): RateLimitConfig {
    return this.config;
  }

  async consume(clientKey: string): Promise<RateLimitDecision> {
    const now = this.nowFn();
    const windowStart = now - this.config.windowMs;
    const existing = this.buckets.get(clientKey) ?? [];
    const active = existing.filter((ts) => ts > windowStart);

    if (active.length < this.config.limit) {
      active.push(now);
      this.buckets.set(clientKey, active);
      const oldest = active[0] ?? now;
      const resetMs = oldest + this.config.windowMs;

      return {
        allowed: true,
        limit: this.config.limit,
        remaining: Math.max(0, this.config.limit - active.length),
        resetAtEpochSec: Math.ceil(resetMs / 1000),
        retryAfterSeconds: 0,
        windowMs: this.config.windowMs,
      };
    }

    this.buckets.set(clientKey, active);
    const oldest = active[0] ?? now;
    const resetMs = oldest + this.config.windowMs;

    return {
      allowed: false,
      limit: this.config.limit,
      remaining: 0,
      resetAtEpochSec: Math.ceil(resetMs / 1000),
      retryAfterSeconds: Math.max(1, Math.ceil((resetMs - now) / 1000)),
      windowMs: this.config.windowMs,
    };
  }
}
