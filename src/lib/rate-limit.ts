import { getPool } from './db';
import { hashClientIp } from './crypto';

const WINDOW_SECONDS = 600; // 10-minute UTC windows
export const REDEEM_TOTAL_LIMIT = 30;
export const REDEEM_FAIL_LIMIT = 10;

export function extractClientIp(request: Request): string {
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const fwd = request.headers.get('x-forwarded-for');
  if (fwd) {
    const first = fwd.split(',')[0]?.trim();
    if (first) return first;
  }
  return 'unknown';
}

function getWindowInfo(nowMs = Date.now()) {
  const windowMs = WINDOW_SECONDS * 1000;
  const windowId = Math.floor(nowMs / windowMs);
  const windowEndMs = (windowId + 1) * windowMs;
  const retryAfterSec = Math.max(1, Math.ceil((windowEndMs - nowMs) / 1000));
  return {
    windowId,
    expiresAt: new Date(windowEndMs),
    retryAfterSec,
  };
}

/**
 * Fix 9: Single atomic increment-and-return upsert against Postgres.
 * Zero SELECT-then-UPDATE race condition.
 */
export async function atomicIncrementRateLimit(
  bucketKey: string,
  expiresAt: Date
): Promise<number> {
  const res = await getPool().query<{ hit_count: number }>(
    `INSERT INTO rate_limits (bucket_key, hit_count, expires_at)
     VALUES ($1, 1, $2)
     ON CONFLICT (bucket_key) DO UPDATE
       SET hit_count = CASE
         WHEN rate_limits.expires_at <= now() THEN 1
         ELSE rate_limits.hit_count + 1
       END,
       expires_at = CASE
         WHEN rate_limits.expires_at <= now() THEN $2
         ELSE rate_limits.expires_at
       END
     RETURNING hit_count`,
    [bucketKey, expiresAt]
  );
  return Number(res.rows[0].hit_count);
}

export async function getRateLimitCount(bucketKey: string): Promise<number> {
  const res = await getPool().query<{ hit_count: number }>(
    `SELECT hit_count FROM rate_limits WHERE bucket_key = $1 AND expires_at > now()`,
    [bucketKey]
  );
  return Number(res.rows[0]?.hit_count ?? 0);
}

export async function checkRedeemRateLimit(request: Request): Promise<{
  allowed: boolean;
  retryAfterSec: number;
  failBucketKey: string;
  windowExpiresAt: Date;
}> {
  const ipHash = hashClientIp(extractClientIp(request));
  const { windowId, expiresAt, retryAfterSec } = getWindowInfo();
  const totalBucketKey = `redeem_total:${ipHash}:${windowId}`;
  const failBucketKey = `redeem_fail:${ipHash}:${windowId}`;

  const [totalHits, failHits] = await Promise.all([
    atomicIncrementRateLimit(totalBucketKey, expiresAt),
    getRateLimitCount(failBucketKey),
  ]);

  const allowed = totalHits <= REDEEM_TOTAL_LIMIT && failHits < REDEEM_FAIL_LIMIT;
  return {
    allowed,
    retryAfterSec,
    failBucketKey,
    windowExpiresAt: expiresAt,
  };
}

export async function recordRedeemFailure(
  failBucketKey: string,
  windowExpiresAt: Date
): Promise<number> {
  return atomicIncrementRateLimit(failBucketKey, windowExpiresAt);
}
