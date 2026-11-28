import type { NextFunction, Request, Response } from 'express';
import { ApiError } from '../utils/ApiError';

/**
 * Tiny in-process rate limiter. Adequate for protecting a single
 * expensive endpoint (e.g. ImageKit auth) from a runaway admin session.
 *
 * For multi-instance deploys, swap this for Redis-backed counting.
 */

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

interface Options {
  /** Window length in milliseconds. */
  windowMs: number;
  /** Max requests allowed per key within the window. */
  max: number;
  /**
   * How a request is attributed to a bucket.
   *
   * WHY THIS IS CONFIGURABLE: the default is the client IP, which is
   * right for a single expensive endpoint. It is WRONG for a
   * customer-facing write endpoint, because a whole carrier-grade NAT or
   * campus network shares one public IP — so "10 requests per IP" really
   * means "10 requests for the entire network", and unrelated customers
   * block each other.
   *
   * A caller can therefore attribute the request to something that
   * identifies the ACTUAL customer (a signed-in user id, a session
   * token) and keep the flood protection while dropping the collateral
   * damage.
   */
  keyBy?: (req: Request) => string;
}

export function rateLimiter(opts: Options) {
  const { windowMs, max, keyBy } = opts;
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = keyBy ? keyBy(req) : (req.ip ?? 'unknown');
    const now = Date.now();
    const bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (bucket.count >= max) {
      // Tell the client WHEN to come back, so a well-behaved client can
      // wait instead of hammering. `Retry-After` is in seconds, rounded
      // up so it never under-says.
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return next(
        ApiError.tooManyRequests(
          'Too many requests, please slow down and try again shortly.'
        )
      );
    }
    bucket.count += 1;
    return next();
  };
}

/**
 * Clear every rate-limit bucket.
 *
 * TEST-ONLY. The buckets live in module scope and are shared across the
 * whole process, so a test suite that exercises a limited endpoint more
 * than `max` times in a window would start failing on the limiter rather
 * than on the behaviour it is actually asserting. The suite calls this
 * in `beforeEach` to get a clean slate.
 *
 * This is NOT a production concern: the limiter is intentionally
 * process-wide, and clearing it is only safe because the only caller is
 * the test harness.
 */
export function resetRateLimitBuckets(): void {
  buckets.clear();
}
