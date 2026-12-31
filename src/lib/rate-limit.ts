import { isIP } from 'node:net';
import type { PoolClient } from 'pg';
import { hashClientIp } from './crypto';

const WINDOW_MS = 600_000;

function clientIp(request: Request) {
  const raw = request.headers.get('x-real-ip')?.trim() ?? '';
  return isIP(raw) ? raw : 'unknown';
}

// The upsert locks both buckets until the redemption transaction commits.
// Another request cannot check the same failure budget before we record its outcome.
export async function reserveAttempt(client: PoolClient, request: Request) {
  const now = Date.now();
  const window = Math.floor(now / WINDOW_MS);
  const end = (window + 1) * WINDOW_MS;
  const suffix = hashClientIp(clientIp(request)) + ':' + window;
  const failureKey = 'redeem_fail:' + suffix;
  const totalKey = 'redeem_total:' + suffix;
  const { rows } = await client.query<{ bucket_key: string; hit_count: number }>(
    `INSERT INTO rate_limits (bucket_key, hit_count, expires_at)
     VALUES ($1, 1, $3), ($2, 0, $3)
     ON CONFLICT (bucket_key) DO UPDATE
       SET hit_count = LEAST(31, rate_limits.hit_count + EXCLUDED.hit_count)
     RETURNING bucket_key, hit_count`, [totalKey, failureKey, new Date(end)]
  );
  const counts = new Map(rows.map(row => [row.bucket_key, row.hit_count]));
  return {
    allowed: counts.get(totalKey)! <= 30 && counts.get(failureKey)! < 10,
    retryAfter: String(Math.ceil((end - now) / 1000)),
    async fail() {
      await client.query('UPDATE rate_limits SET hit_count = hit_count + 1 WHERE bucket_key = $1', [failureKey]);
    },
  };
}
