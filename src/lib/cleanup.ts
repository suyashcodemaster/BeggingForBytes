import { getPool, withTransaction } from './db';
import { lockQuotaLedgers, releaseReservedLocked, releaseUsedLocked } from './quota';
import { abortR2MultipartUpload, deleteR2Object, headR2Object } from './r2';

export interface CleanupSummary {
  expiredUploadsAborted: number;
  expiredSharesDeleted: number;
  unreleasedReclaimed: number;
  rateLimitsDeleted: number;
  errors: number;
}

/**
 * Fix 8: Idempotent cleanup with NO advisory lock.
 * Safe under concurrent cron/opportunistic invocations because:
 * - Every DB state transition re-checks status / quota_released_at IS NULL under row lock.
 * - Fixed lock order (global_quota -> user_quotas -> transfers) prevents deadlocks.
 * - Quota is released ONLY after R2 confirms abort/delete, and at most once.
 * - Invariant: completed_at IS NULL => reserved_bytes + active_uploads; completed_at IS NOT NULL => used_bytes.
 */
export async function runCleanup(options?: { limit?: number }): Promise<CleanupSummary> {
  const limit = Math.max(1, Math.min(100, options?.limit ?? 50));
  const pool = getPool();
  const summary: CleanupSummary = {
    expiredUploadsAborted: 0,
    expiredSharesDeleted: 0,
    unreleasedReclaimed: 0,
    rateLimitsDeleted: 0,
    errors: 0,
  };

  // 1. Expired incomplete uploads (INITIATED, COMPLETING, ABORTING) — Fix 4
  const staleRes = await pool.query<{
    id: string;
    user_id: string;
    status: string;
    declared_size: string;
    object_key: string;
    r2_upload_id: string | null;
    write_id: string;
  }>(
    `SELECT id, user_id, status, declared_size, object_key, r2_upload_id, write_id
     FROM transfers
     WHERE status IN ('INITIATED', 'COMPLETING', 'ABORTING')
       AND upload_expires_at <= now()
     ORDER BY upload_expires_at ASC
     LIMIT $1`,
    [limit]
  );

  for (const row of staleRes.rows) {
    try {
      if (row.r2_upload_id) {
        await abortR2MultipartUpload(row.object_key, row.r2_upload_id);
      }

      // If a COMPLETING request finished writing to R2 just before timing out,
      // remove the orphan object before releasing reserved quota.
      let objectDeleted = false;
      if (row.status === 'COMPLETING') {
        const head = await headR2Object(row.object_key);
        if (head.exists && head.writeId === row.write_id) {
          await deleteR2Object(row.object_key);
          objectDeleted = true;
        }
      }

      const released = await withTransaction(async (client) => {
        await lockQuotaLedgers(client, row.user_id);
        const tRes = await client.query<{
          status: string;
          quota_released_at: Date | null;
          completed_at: Date | null;
        }>(
          `SELECT status, quota_released_at, completed_at
           FROM transfers
           WHERE id = $1
           FOR UPDATE`,
          [row.id]
        );
        const current = tRes.rows[0];
        if (
          !current ||
          !['INITIATED', 'COMPLETING', 'ABORTING'].includes(current.status) ||
          current.completed_at !== null ||
          current.quota_released_at !== null
        ) {
          return false;
        }
        await releaseReservedLocked(client, row.user_id, Number(row.declared_size));
        await client.query(
          `UPDATE transfers
           SET status = CASE WHEN status = 'ABORTING' THEN 'ABORTED' ELSE 'EXPIRED' END,
               r2_upload_id = NULL,
               aborted_at = COALESCE(aborted_at, now()),
               object_deleted_at = CASE WHEN $2 THEN COALESCE(object_deleted_at, now()) ELSE object_deleted_at END,
               quota_released_at = now()
           WHERE id = $1`,
          [row.id, objectDeleted]
        );
        return true;
      });

      if (released) summary.expiredUploadsAborted += 1;
    } catch {
      summary.errors += 1;
    }
  }

  // 2. Expired COMPLETED shares — clear encrypted code first, then delete R2 object, then release used_bytes
  const expiredRes = await pool.query<{
    id: string;
    user_id: string;
    declared_size: string;
    object_key: string;
  }>(
    `SELECT id, user_id, declared_size, object_key
     FROM transfers
     WHERE status = 'COMPLETED'
       AND expires_at <= now()
     ORDER BY expires_at ASC
     LIMIT $1`,
    [limit]
  );

  for (const row of expiredRes.rows) {
    try {
      // Mark EXPIRED & erase code ciphertext immediately (blocks re-copy & redeem)
      const transitioned = await pool.query(
        `UPDATE transfers
         SET status = 'EXPIRED',
             code_ciphertext = NULL,
             code_iv = NULL,
             code_auth_tag = NULL
         WHERE id = $1 AND status = 'COMPLETED' AND expires_at <= now()
         RETURNING id`,
        [row.id]
      );
      if (transitioned.rowCount === 0) continue;

      await deleteR2Object(row.object_key);

      const released = await withTransaction(async (client) => {
        await lockQuotaLedgers(client, row.user_id);
        const tRes = await client.query<{
          status: string;
          quota_released_at: Date | null;
          completed_at: Date | null;
        }>(
          `SELECT status, quota_released_at, completed_at
           FROM transfers
           WHERE id = $1
           FOR UPDATE`,
          [row.id]
        );
        const current = tRes.rows[0];
        if (!current || current.status !== 'EXPIRED' || current.quota_released_at !== null) {
          return false;
        }
        if (current.completed_at !== null) {
          await releaseUsedLocked(client, row.user_id, Number(row.declared_size));
        } else {
          await releaseReservedLocked(client, row.user_id, Number(row.declared_size));
        }
        await client.query(
          `UPDATE transfers
           SET object_deleted_at = COALESCE(object_deleted_at, now()),
               quota_released_at = now()
           WHERE id = $1`,
          [row.id]
        );
        return true;
      });

      if (released) summary.expiredSharesDeleted += 1;
    } catch {
      summary.errors += 1;
    }
  }

  // 3. Unreleased REVOKED / EXPIRED / FAILED rows (e.g., transient R2 delete failure earlier)
  const unreleasedRes = await pool.query<{
    id: string;
    user_id: string;
    status: string;
    declared_size: string;
    object_key: string;
    r2_upload_id: string | null;
    completed_at: Date | null;
    object_deleted_at: Date | null;
  }>(
    `SELECT id, user_id, status, declared_size, object_key, r2_upload_id, completed_at, object_deleted_at
     FROM transfers
     WHERE quota_released_at IS NULL
       AND status IN ('REVOKED', 'EXPIRED', 'FAILED')
     ORDER BY created_at ASC
     LIMIT $1`,
    [limit]
  );

  for (const row of unreleasedRes.rows) {
    try {
      if (row.r2_upload_id) {
        await abortR2MultipartUpload(row.object_key, row.r2_upload_id);
      }
      if (!row.object_deleted_at) {
        await deleteR2Object(row.object_key);
      }

      const released = await withTransaction(async (client) => {
        await lockQuotaLedgers(client, row.user_id);
        const tRes = await client.query<{
          status: string;
          quota_released_at: Date | null;
          completed_at: Date | null;
        }>(
          `SELECT status, quota_released_at, completed_at
           FROM transfers
           WHERE id = $1
           FOR UPDATE`,
          [row.id]
        );
        const current = tRes.rows[0];
        if (
          !current ||
          !['REVOKED', 'EXPIRED', 'FAILED'].includes(current.status) ||
          current.quota_released_at !== null
        ) {
          return false;
        }
        if (current.completed_at !== null) {
          await releaseUsedLocked(client, row.user_id, Number(row.declared_size));
        } else {
          await releaseReservedLocked(client, row.user_id, Number(row.declared_size));
        }
        await client.query(
          `UPDATE transfers
           SET r2_upload_id = NULL,
               object_deleted_at = COALESCE(object_deleted_at, now()),
               quota_released_at = now()
           WHERE id = $1`,
          [row.id]
        );
        return true;
      });

      if (released) summary.unreleasedReclaimed += 1;
    } catch {
      summary.errors += 1;
    }
  }

  // 4. Prune expired rate-limit buckets
  try {
    const rlRes = await pool.query(`DELETE FROM rate_limits WHERE expires_at <= now()`);
    summary.rateLimitsDeleted = rlRes.rowCount ?? 0;
  } catch {
    summary.errors += 1;
  }

  return summary;
}
