import { isIP } from 'node:net';
import { hashClientIp } from './crypto';
import { getPool } from './db';

const WINDOW_MS = 600_000;

type Lookup = {
  allowed: boolean;
  id: string | null;
  filename: string;
  declared_size: string;
  sha256_hex: string;
  object_key: string;
  expires_at: Date;
};

// One statement holds the locks only inside Postgres. A burst of requests must
// not wait for a network round trip between each counter update and commit.
export async function redeemWithinLimit(request: Request, codeHmac: string | null) {
  const rawIp = request.headers.get('x-real-ip')?.trim() ?? '';
  const ip = isIP(rawIp) ? rawIp : 'unknown';
  const now = Date.now();
  const window = Math.floor(now / WINDOW_MS);
  const end = (window + 1) * WINDOW_MS;
  const suffix = hashClientIp(ip) + ':' + window;

  const {
    rows: [row],
  } = await getPool().query<Lookup>(
    `WITH candidate AS MATERIALIZED (
       SELECT id FROM transfers
       WHERE code_hmac = $4 AND status = 'COMPLETED' AND expires_at > clock_timestamp() + interval '1 second'
       FOR UPDATE
     ), charge AS (
       SELECT CASE WHEN EXISTS (SELECT 1 FROM candidate) THEN 0 ELSE 1 END AS failed
     ), counts AS (
       INSERT INTO rate_limits (bucket_key, hit_count, expires_at)
       VALUES ($1, 1, $3), ($2, (SELECT failed FROM charge), $3)
       ON CONFLICT (bucket_key) DO UPDATE
         SET hit_count = LEAST(31, rate_limits.hit_count + EXCLUDED.hit_count)
       RETURNING bucket_key, hit_count
     ), budget AS (
       -- Count this attempt toward the total. Only previous failures block it.
       SELECT (SELECT hit_count FROM counts WHERE bucket_key = $1) <= 30
          AND (SELECT hit_count FROM counts WHERE bucket_key = $2) - failed < 10 AS allowed
       FROM charge
     ), redeemed AS (
       UPDATE transfers SET download_count = download_count + 1, last_redeemed_at = clock_timestamp()
       WHERE id = (SELECT id FROM candidate) AND (SELECT allowed FROM budget)
       RETURNING id, filename, declared_size, sha256_hex, object_key, expires_at
     )
     SELECT budget.allowed, redeemed.* FROM budget LEFT JOIN redeemed ON true`,
    ['redeem_total:' + suffix, 'redeem_fail:' + suffix, new Date(end), codeHmac]
  );
  return { row, retryAfter: String(Math.max(1, Math.ceil((end - Date.now()) / 1000))) };
}
