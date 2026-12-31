import { getPool, withTransaction } from './db';
import { lockQuotaLedgers, releaseReservedLocked, releaseUsedLocked } from './quota';
import { abortR2MultipartUpload, deleteR2Object, headR2Object } from './r2';

interface Retirement {
  id: string;
  user_id: string;
  status: 'ABORTING' | 'REVOKED' | 'EXPIRED' | 'FAILED';
  declared_size: string;
  object_key: string;
  write_id: string;
  r2_upload_id: string | null;
  completed_at: Date | null;
  quota_released_at: Date | null;
}

const fields = `id, user_id, status, declared_size, object_key, write_id,
  r2_upload_id, completed_at, quota_released_at`;

// Callers commit a non-writable status before touching storage. A crash at any
// point leaves a retryable row. Concurrent workers may repeat storage calls.
async function reclaim(row: Retirement) {
  if (row.quota_released_at) return false;
  const { object_key: key, user_id: owner } = row;
  if (row.r2_upload_id) await abortR2MultipartUpload(key, row.r2_upload_id);

  // NoSuchUpload can also mean the last completion succeeded outside Postgres.
  const head = await headR2Object(key);
  if (head.exists) {
    if (head.writeId !== row.write_id) throw new Error('Object ownership could not be confirmed');
    await deleteR2Object(key);
    if ((await headR2Object(key)).exists) throw new Error('Object still present');
  }

  return withTransaction(async (client) => {
    await lockQuotaLedgers(client, owner);
    const released = await client.query(
      `UPDATE transfers SET
         status = CASE WHEN status = 'ABORTING' THEN 'ABORTED' ELSE status END,
         aborted_at = CASE WHEN completed_at IS NULL THEN COALESCE(aborted_at, now()) ELSE aborted_at END,
         r2_upload_id = NULL, object_deleted_at = now(), quota_released_at = now()
       WHERE id = $1 AND user_id = $2 AND status = $3 AND quota_released_at IS NULL`,
      [row.id, owner, row.status]
    );
    if (!released.rowCount) return false;
    const release = row.completed_at ? releaseUsedLocked : releaseReservedLocked;
    await release(client, owner, Number(row.declared_size));
    return true;
  });
}

export async function endTransfer(id: string, userId: string, action: 'abort' | 'revoke') {
  const revoke = action === 'revoke';
  const {
    rows: [row],
  } = await getPool().query<Retirement>(
    `UPDATE transfers SET status = $3, code_ciphertext = NULL, code_iv = NULL, code_auth_tag = NULL,
       revoked_at = CASE WHEN $3 = 'REVOKED' THEN COALESCE(revoked_at, now()) ELSE revoked_at END
     WHERE id = $1 AND user_id = $2 AND status = ANY($4::text[]) AND quota_released_at IS NULL
     RETURNING ${fields}`,
    [
      id,
      userId,
      revoke ? 'REVOKED' : 'ABORTING',
      revoke ? ['COMPLETED', 'REVOKED'] : ['INITIATED', 'COMPLETING', 'ABORTING'],
    ]
  );
  if (!row) {
    const {
      rows: [current],
    } = await getPool().query(
      'SELECT status, quota_released_at, object_deleted_at FROM transfers WHERE id=$1 AND user_id=$2',
      [id, userId]
    );
    if (!current) return 'missing';
    if (
      current.status === (revoke ? 'REVOKED' : 'ABORTED') &&
      current.quota_released_at &&
      (!revoke || current.object_deleted_at)
    )
      return 'done';
    return 'conflict';
  }
  try {
    await reclaim(row);
    return 'done';
  } catch {
    return 'incomplete';
  }
}

export async function runCleanup(options: { limit: number; userId?: string }) {
  const pool = getPool();
  const summary = {
    expiredUploadsAborted: 0,
    expiredSharesDeleted: 0,
    unreleasedReclaimed: 0,
    rateLimitsDeleted: 0,
    errors: 0,
  };
  // Claim expiry before deletion, so a concurrent finalizer cannot publish a removed file.
  // Wait for any concurrent claim. Skipping a locked row can make a racing start see
  // stale reservations and return 429 while the other request is freeing its slots.
  const { rows } = await pool.query<Retirement>(
    `WITH due AS (
       SELECT id FROM transfers
       WHERE quota_released_at IS NULL AND (
         (status IN ('INITIATED','COMPLETING') AND upload_expires_at <= now()) OR
         (status = 'COMPLETED' AND expires_at <= now()) OR
         status IN ('ABORTING','REVOKED','EXPIRED','FAILED')
       )
       ORDER BY (user_id = $2) DESC, COALESCE(expires_at, upload_expires_at), id
       LIMIT $1 FOR UPDATE
     )
     UPDATE transfers SET
       status = CASE WHEN status IN ('INITIATED','COMPLETING','COMPLETED') THEN 'EXPIRED' ELSE status END,
       code_ciphertext = NULL, code_iv = NULL, code_auth_tag = NULL
     WHERE id IN (SELECT id FROM due) RETURNING ${fields}`,
    [Math.min(100, options.limit), options.userId ?? null]
  );

  // Bound storage concurrency. The status and release marker make overlapping runs safe.
  async function sweep() {
    for (let row = rows.pop(); row; row = rows.pop()) {
      try {
        if (!(await reclaim(row))) continue;
        if (row.status !== 'EXPIRED') summary.unreleasedReclaimed++;
        else if (row.completed_at) summary.expiredSharesDeleted++;
        else summary.expiredUploadsAborted++;
      } catch {
        summary.errors++;
      }
    }
  }
  await Promise.all([sweep(), sweep(), sweep()]);
  if (!options.userId) {
    const pruned = await pool.query('DELETE FROM rate_limits WHERE expires_at <= now()');
    summary.rateLimitsDeleted = pruned.rowCount ?? 0;
  }
  return summary;
}
