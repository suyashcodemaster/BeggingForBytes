import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { apiError, readJsonBody, requireSession } from '@/lib/api-utils';
import { runCleanup } from '@/lib/cleanup';
import { getPool, withTransaction } from '@/lib/db';
import { lockQuotaLedgers, releaseReservedLocked, reserveQuota } from '@/lib/quota';
import { abortR2MultipartUpload, createR2MultipartUpload } from '@/lib/r2';
import { computeTotalParts, PART_SIZE_BYTES, validateStartUploadBody } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface TransferStartRow {
  id: string;
  status: string;
  filename: string;
  declared_size: string;
  part_size: number;
  total_parts: number;
  object_key: string;
  r2_upload_id: string | null;
  write_id: string;
  upload_expires_at: Date;
}

/**
 * Fix 7: If an idempotent replay finds an active row without r2_upload_id,
 * create one, save it ONLY IF still NULL, and abort any extra upload if another
 * concurrent caller won the race.
 */
async function ensureR2UploadId(row: TransferStartRow): Promise<string> {
  if (row.r2_upload_id) return row.r2_upload_id;

  const newUploadId = await createR2MultipartUpload({
    objectKey: row.object_key,
    filename: row.filename,
    writeId: row.write_id,
  });

  const pool = getPool();
  const saved = await pool.query<{ r2_upload_id: string }>(
    `UPDATE transfers
     SET r2_upload_id = $1
     WHERE id = $2 AND r2_upload_id IS NULL
     RETURNING r2_upload_id`,
    [newUploadId, row.id]
  );

  if (saved.rows[0]?.r2_upload_id) {
    return saved.rows[0].r2_upload_id;
  }

  // Another concurrent request saved r2_upload_id first — abort our extra upload immediately.
  await abortR2MultipartUpload(row.object_key, newUploadId).catch(() => {});

  const reread = await pool.query<{ r2_upload_id: string | null }>(
    `SELECT r2_upload_id FROM transfers WHERE id = $1`,
    [row.id]
  );
  if (!reread.rows[0]?.r2_upload_id) {
    throw new Error('Failed to persist or retrieve R2 multipart upload ID.');
  }
  return reread.rows[0].r2_upload_id;
}

async function handleReplay(row: TransferStartRow) {
  const isActive =
    (row.status === 'INITIATED' || row.status === 'COMPLETING') &&
    new Date(row.upload_expires_at).getTime() > Date.now();

  if (!isActive) {
    return apiError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This idempotency key was already used for a transfer that is no longer active.'
    );
  }

  try {
    await ensureR2UploadId(row);
  } catch {
    return apiError(502, 'STORAGE_UNAVAILABLE', 'Object storage could not initialize the multipart upload.');
  }

  return NextResponse.json(
    {
      transferId: row.id,
      status: row.status,
      partSize: row.part_size,
      totalParts: row.total_parts,
      uploadExpiresAt: new Date(row.upload_expires_at).toISOString(),
    },
    { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
  );
}

export async function POST(request: Request) {
  const auth = await requireSession();
  if (auth.response) return auth.response;
  const userId = auth.session.user.id;

  const body = await readJsonBody(request);
  const validated = validateStartUploadBody(body);
  if (!validated.data) {
    return apiError(400, 'INVALID_INPUT', validated.error ?? 'Invalid request.');
  }
  const input = validated.data;

  // Fallback 2 opportunistic cleanup: reclaim expired items before checking quotas (best-effort)
  await runCleanup({ limit: 15 }).catch(() => {});

  const pool = getPool();

  // Fast path: check existing idempotency key before acquiring quota locks
  const existingFast = await pool.query<TransferStartRow>(
    `SELECT id, status, filename, declared_size, part_size, total_parts,
            object_key, r2_upload_id, write_id, upload_expires_at
     FROM transfers
     WHERE user_id = $1 AND idempotency_key = $2`,
    [userId, input.idempotencyKey]
  );
  if (existingFast.rows[0]) {
    return handleReplay(existingFast.rows[0]);
  }

  const transferId = crypto.randomUUID();
  const writeId = crypto.randomUUID();
  const objectKey = `transfers/${userId}/${transferId}`;
  const totalParts = computeTotalParts(input.sizeBytes);

  type TxResult =
    | { kind: 'created'; row: TransferStartRow }
    | { kind: 'replay'; row: TransferStartRow }
    | { kind: 'quota_error'; code: string; status: number; message: string };

  let txResult: TxResult;
  try {
    txResult = await withTransaction(async (client) => {
      // Lock order: global_quota -> user_quotas -> transfers
      await lockQuotaLedgers(client, userId);

      // Re-check idempotency key under quota lock so concurrent identical /start
      // requests replay cleanly even when active_uploads is already at its limit.
      const existingLocked = await client.query<TransferStartRow>(
        `SELECT id, status, filename, declared_size, part_size, total_parts,
                object_key, r2_upload_id, write_id, upload_expires_at
         FROM transfers
         WHERE user_id = $1 AND idempotency_key = $2`,
        [userId, input.idempotencyKey]
      );
      if (existingLocked.rows[0]) {
        return { kind: 'replay', row: existingLocked.rows[0] };
      }

      const quota = await reserveQuota(client, userId, input.sizeBytes);
      if (!quota.ok) {
        return {
          kind: 'quota_error',
          code: quota.code,
          status: quota.status,
          message: quota.message,
        };
      }

      // Use a SAVEPOINT so a concurrent duplicate idempotency_key insert can roll back
      // only the insert+quota inside this tx cleanly without returning 500.
      await client.query('SAVEPOINT sp_insert_transfer');
      try {
        const ins = await client.query<TransferStartRow>(
          `INSERT INTO transfers (
             id, user_id, idempotency_key, status,
             filename, declared_size, part_size, total_parts,
             file_last_modified, partial_hash,
             object_key, r2_upload_id, write_id, expiry_hours,
             upload_expires_at
           )
           VALUES (
             $1, $2, $3, 'INITIATED',
             $4, $5, $6, $7,
             $8, $9,
             $10, NULL, $11, $12,
             now() + interval '24 hours'
           )
           RETURNING id, status, filename, declared_size, part_size, total_parts,
                     object_key, r2_upload_id, write_id, upload_expires_at`,
          [
            transferId,
            userId,
            input.idempotencyKey,
            input.filename,
            input.sizeBytes,
            PART_SIZE_BYTES,
            totalParts,
            input.lastModified,
            input.partialHash,
            objectKey,
            writeId,
            input.expiryHours,
          ]
        );
        await client.query('RELEASE SAVEPOINT sp_insert_transfer');
        return { kind: 'created', row: ins.rows[0] };
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          await client.query('ROLLBACK TO SAVEPOINT sp_insert_transfer');
          // Roll back quota updates by throwing sentinel? Simpler: release reserved right here!
          await releaseReservedLocked(client, userId, input.sizeBytes);
          await client.query(
            `UPDATE user_daily_usage
             SET bytes_reserved = GREATEST(0, bytes_reserved - $1)
             WHERE user_id = $2 AND usage_date = (now() AT TIME ZONE 'UTC')::date`,
            [input.sizeBytes, userId]
          );
          const dup = await client.query<TransferStartRow>(
            `SELECT id, status, filename, declared_size, part_size, total_parts,
                    object_key, r2_upload_id, write_id, upload_expires_at
             FROM transfers
             WHERE user_id = $1 AND idempotency_key = $2`,
            [userId, input.idempotencyKey]
          );
          if (dup.rows[0]) {
            return { kind: 'replay', row: dup.rows[0] };
          }
        }
        throw err;
      }
    });
  } catch {
    return apiError(500, 'INTERNAL_ERROR', 'Failed to reserve upload quota.');
  }

  if (txResult.kind === 'quota_error') {
    return apiError(txResult.status, txResult.code, txResult.message);
  }
  if (txResult.kind === 'replay') {
    return handleReplay(txResult.row);
  }

  const row = txResult.row;
  try {
    await ensureR2UploadId(row);
  } catch {
    // R2 did not confirm upload creation — fail this transfer & release reserved quota immediately.
    // Note: daily usage stays non-refundable to deter churn if upstream keeps failing.
    await withTransaction(async (client) => {
      await lockQuotaLedgers(client, userId);
      const tRes = await client.query<{
        status: string;
        r2_upload_id: string | null;
        quota_released_at: Date | null;
      }>(
        `SELECT status, r2_upload_id, quota_released_at
         FROM transfers
         WHERE id = $1
         FOR UPDATE`,
        [row.id]
      );
      const current = tRes.rows[0];
      if (
        current &&
        current.status === 'INITIATED' &&
        current.r2_upload_id === null &&
        current.quota_released_at === null
      ) {
        await releaseReservedLocked(client, userId, Number(row.declared_size));
        await client.query(
          `UPDATE transfers
           SET status = 'FAILED', quota_released_at = now()
           WHERE id = $1`,
          [row.id]
        );
      }
    }).catch(() => {});
    return apiError(502, 'STORAGE_UNAVAILABLE', 'Object storage could not initialize the multipart upload.');
  }

  return NextResponse.json(
    {
      transferId: row.id,
      status: row.status,
      partSize: row.part_size,
      totalParts: row.total_parts,
      uploadExpiresAt: new Date(row.upload_expires_at).toISOString(),
    },
    { status: 201, headers: { 'Cache-Control': 'private, no-store' } }
  );
}
