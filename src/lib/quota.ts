import type { PoolClient } from 'pg';
import {
  GLOBAL_STORAGE_LIMIT_BYTES,
  MAX_CONCURRENT_UPLOADS,
  USER_DAILY_LIMIT_BYTES,
  USER_STORAGE_LIMIT_BYTES,
} from './validation';

export type ReserveFailureCode =
  | 'GLOBAL_QUOTA_EXCEEDED'
  | 'USER_STORAGE_QUOTA_EXCEEDED'
  | 'CONCURRENT_UPLOAD_LIMIT'
  | 'DAILY_QUOTA_EXCEEDED';

/**
 * Always locks global_quota (id=1) BEFORE user_quotas (user_id) to guarantee
 * deadlock freedom across all quota reserve/commit/release transactions.
 */
export async function lockQuotaLedgers(client: PoolClient, userId: string) {
  await client.query(
    `INSERT INTO user_quotas (user_id, used_bytes, reserved_bytes, active_uploads)
     VALUES ($1, 0, 0, 0)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );

  const gRes = await client.query<{ used_bytes: string; reserved_bytes: string }>(
    `SELECT used_bytes, reserved_bytes FROM global_quota WHERE id = 1 FOR UPDATE`
  );
  if (gRes.rows.length === 0) {
    throw new Error('global_quota row (id = 1) is missing. Run npm run migrate.');
  }

  const uRes = await client.query<{
    used_bytes: string;
    reserved_bytes: string;
    active_uploads: number;
  }>(
    `SELECT used_bytes, reserved_bytes, active_uploads
     FROM user_quotas
     WHERE user_id = $1
     FOR UPDATE`,
    [userId]
  );

  return {
    globalUsed: BigInt(gRes.rows[0].used_bytes),
    globalReserved: BigInt(gRes.rows[0].reserved_bytes),
    userUsed: BigInt(uRes.rows[0].used_bytes),
    userReserved: BigInt(uRes.rows[0].reserved_bytes),
    userActiveUploads: Number(uRes.rows[0].active_uploads),
  };
}

export async function reserveQuota(
  client: PoolClient,
  userId: string,
  sizeBytes: number
): Promise<{ ok: true } | { ok: false; code: ReserveFailureCode; status: number; message: string }> {
  const size = BigInt(sizeBytes);
  const ledger = await lockQuotaLedgers(client, userId);

  if (ledger.globalUsed + ledger.globalReserved + size > BigInt(GLOBAL_STORAGE_LIMIT_BYTES)) {
    return {
      ok: false,
      code: 'GLOBAL_QUOTA_EXCEEDED',
      status: 507,
      message: 'Service storage capacity is temporarily full. Please try again after active transfers expire.',
    };
  }
  if (ledger.userUsed + ledger.userReserved + size > BigInt(USER_STORAGE_LIMIT_BYTES)) {
    return {
      ok: false,
      code: 'USER_STORAGE_QUOTA_EXCEEDED',
      status: 507,
      message: 'Your active storage limit (1.5 GB) would be exceeded. Revoke or wait for existing shares to expire.',
    };
  }
  if (ledger.userActiveUploads + 1 > MAX_CONCURRENT_UPLOADS) {
    return {
      ok: false,
      code: 'CONCURRENT_UPLOAD_LIMIT',
      status: 429,
      message: `Maximum ${MAX_CONCURRENT_UPLOADS} concurrent uploads allowed. Finish or cancel an active upload first.`,
    };
  }

  await client.query(
    `INSERT INTO user_daily_usage (user_id, usage_date, bytes_reserved)
     VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 0)
     ON CONFLICT (user_id, usage_date) DO NOTHING`,
    [userId]
  );
  const dRes = await client.query<{ bytes_reserved: string }>(
    `SELECT bytes_reserved
     FROM user_daily_usage
     WHERE user_id = $1 AND usage_date = (now() AT TIME ZONE 'UTC')::date
     FOR UPDATE`,
    [userId]
  );
  const dailyReserved = BigInt(dRes.rows[0].bytes_reserved);
  if (dailyReserved + size > BigInt(USER_DAILY_LIMIT_BYTES)) {
    return {
      ok: false,
      code: 'DAILY_QUOTA_EXCEEDED',
      status: 429,
      message: 'Daily upload limit (3 GB UTC/day) reached. Resets at 00:00 UTC.',
    };
  }

  await client.query(
    `UPDATE global_quota
     SET reserved_bytes = reserved_bytes + $1, updated_at = now()
     WHERE id = 1`,
    [sizeBytes]
  );
  await client.query(
    `UPDATE user_quotas
     SET reserved_bytes = reserved_bytes + $1,
         active_uploads = active_uploads + 1,
         updated_at = now()
     WHERE user_id = $2`,
    [sizeBytes, userId]
  );
  await client.query(
    `UPDATE user_daily_usage
     SET bytes_reserved = bytes_reserved + $1
     WHERE user_id = $2 AND usage_date = (now() AT TIME ZONE 'UTC')::date`,
    [sizeBytes, userId]
  );

  return { ok: true };
}

/**
 * Moves reserved bytes to used bytes and decrements active_uploads by 1.
 * Caller must already hold locks via lockQuotaLedgers(client, userId).
 */
export async function commitReservedToUsedLocked(
  client: PoolClient,
  userId: string,
  sizeBytes: number
): Promise<void> {
  await client.query(
    `UPDATE global_quota
     SET reserved_bytes = GREATEST(0, reserved_bytes - $1),
         used_bytes = used_bytes + $1,
         updated_at = now()
     WHERE id = 1`,
    [sizeBytes]
  );
  await client.query(
    `UPDATE user_quotas
     SET reserved_bytes = GREATEST(0, reserved_bytes - $1),
         used_bytes = used_bytes + $1,
         active_uploads = GREATEST(0, active_uploads - 1),
         updated_at = now()
     WHERE user_id = $2`,
    [sizeBytes, userId]
  );
}

/**
 * Releases reserved bytes and decrements active_uploads by 1 (never refunds daily budget).
 * Caller must already hold locks via lockQuotaLedgers(client, userId).
 */
export async function releaseReservedLocked(
  client: PoolClient,
  userId: string,
  sizeBytes: number
): Promise<void> {
  await client.query(
    `UPDATE global_quota
     SET reserved_bytes = GREATEST(0, reserved_bytes - $1),
         updated_at = now()
     WHERE id = 1`,
    [sizeBytes]
  );
  await client.query(
    `UPDATE user_quotas
     SET reserved_bytes = GREATEST(0, reserved_bytes - $1),
         active_uploads = GREATEST(0, active_uploads - 1),
         updated_at = now()
     WHERE user_id = $2`,
    [sizeBytes, userId]
  );
}

/**
 * Releases used bytes (after confirmed R2 DeleteObject).
 * Caller must already hold locks via lockQuotaLedgers(client, userId).
 */
export async function releaseUsedLocked(
  client: PoolClient,
  userId: string,
  sizeBytes: number
): Promise<void> {
  await client.query(
    `UPDATE global_quota
     SET used_bytes = GREATEST(0, used_bytes - $1),
         updated_at = now()
     WHERE id = 1`,
    [sizeBytes]
  );
  await client.query(
    `UPDATE user_quotas
     SET used_bytes = GREATEST(0, used_bytes - $1),
         updated_at = now()
     WHERE user_id = $2`,
    [sizeBytes, userId]
  );
}
