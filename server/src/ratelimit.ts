// In-memory token buckets keyed by carId (reports) or client IP (describe/speak).
// Memory is bounded: least-recently-used keys are evicted past maxKeys. Per-process only: in Lambda
// each warm instance limits independently, and API Gateway stage throttling is the global backstop.

export interface RateLimitOptions {
  /** Burst size. */
  capacity: number;
  /** Tokens added per second. */
  refillPerSec: number;
  maxKeys?: number;
}

export class TokenBucketLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private opts: RateLimitOptions) {}

  /** Take `cost` tokens; returns 0 if allowed, else the seconds to wait before retrying. */
  take(key: string, now: number, cost = 1): number {
    const { capacity, refillPerSec } = this.opts;
    let b = this.buckets.get(key);
    if (b) {
      this.buckets.delete(key);
      b.tokens = Math.min(capacity, b.tokens + ((now - b.at) / 1000) * refillPerSec);
      b.at = now;
    } else {
      b = { tokens: capacity, at: now };
    }
    this.buckets.set(key, b);
    const max = this.opts.maxKeys ?? 10_000;
    while (this.buckets.size > max) this.buckets.delete(this.buckets.keys().next().value as string);
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return 0;
    }
    return Math.max(1, Math.ceil((cost - b.tokens) / refillPerSec));
  }
}
