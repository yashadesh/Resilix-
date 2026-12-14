export interface BackoffOptions {
  /** Base delay in milliseconds for attempt 1 (default: 500ms) */
  baseDelayMs?: number;
  /** Maximum delay ceiling in milliseconds (default: 30000ms) */
  maxDelayMs?: number;
  /** Minimum jitter floor in milliseconds to prevent 0ms spin loops (default: 50ms) */
  minDelayMs?: number;
  /** Injectable PRNG returning [0, 1) for deterministic testing */
  randomFn?: () => number;
}

export interface BackoffResult {
  attempt: number;
  exponentialCapMs: number;
  delayMs: number;
}

/**
 * AWS Architecture Blog "Full Jitter" exponential backoff algorithm:
 *   cap = min(maxDelayMs, baseDelayMs * 2^(attempt - 1))
 *   delay = max(minDelayMs, floor(random() * cap))
 *
 * Prevents thundering-herd retry storms across distributed worker pools.
 */
export function calculateExponentialBackoffWithJitter(
  attempt: number,
  options: BackoffOptions = {}
): BackoffResult {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new RangeError(`Backoff attempt must be a positive integer >= 1, received ${attempt}`);
  }

  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  const minDelayMs = options.minDelayMs ?? 50;
  const randomFn = options.randomFn ?? Math.random;

  const unclamped = baseDelayMs * Math.pow(2, attempt - 1);
  const exponentialCapMs = Math.min(maxDelayMs, unclamped);
  const sample = Math.min(0.9999999, Math.max(0, randomFn()));
  const jittered = Math.floor(sample * exponentialCapMs);
  const delayMs = Math.min(exponentialCapMs, Math.max(minDelayMs, jittered));

  return {
    attempt,
    exponentialCapMs,
    delayMs,
  };
}
