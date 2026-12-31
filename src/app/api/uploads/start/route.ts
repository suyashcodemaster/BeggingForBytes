import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { apiError, readJsonBody, requireSession } from '@/lib/api-utils';
import { runCleanup } from '@/lib/cleanup';
import { getPool, withTransaction } from '@/lib/db';
import { initializeUpload } from '@/lib/init-upload';
import { lockQuotaLedgers, reserveQuota } from '@/lib/quota';
import { computeTotalParts, PART_SIZE_BYTES, validateStartUploadBody } from '@/lib/validation';

const fields = `id, status, filename, declared_size, part_size, total_parts, object_key,
  r2_upload_id, write_id, upload_expires_at, file_last_modified, partial_hash, sha256_hex, expiry_hours`;
const lookup = `SELECT ${fields} FROM transfers WHERE user_id = $1 AND idempotency_key = $2`;

export async function POST(request: Request) {
  const auth = await requireSession();
  if (auth.response) return auth.response;
  const userId = auth.session.user.id;
  const { data, error } = validateStartUploadBody(await readJsonBody(request));
  if (!data) return apiError(400, 'INVALID_INPUT', error ?? 'Invalid request.');
  const key = [userId, data.idempotencyKey];

  async function start(input: NonNullable<typeof data>) {
    const existing = await getPool().query(lookup, key);
    if (existing.rowCount) return { row: existing.rows[0], status: 200 };
    await runCleanup({ limit: 5, userId }).catch(() => {});
    return withTransaction(async (client) => {
      // This lock serializes new reservations. Any insert error rolls back the entire reservation.
      const ledger = await lockQuotaLedgers(client, userId);
      const replay = await client.query(lookup, key);
      if (replay.rowCount) return { row: replay.rows[0], status: 200 };

      const quota = await reserveQuota(client, userId, input.sizeBytes, ledger);
      if (!quota.ok) return { error: apiError(quota.status, quota.code, quota.message) };
      const id = randomUUID();
      const { rows } = await client.query(
        `INSERT INTO transfers (
           id, user_id, idempotency_key, status, filename, declared_size, part_size, total_parts,
           file_last_modified, partial_hash, object_key, expiry_hours, sha256_hex, upload_expires_at
         ) VALUES ($1, $2, $3, 'INITIATED', $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + interval '24 hours')
         RETURNING ${fields}`,
        [
          id,
          ...key,
          input.filename,
          input.sizeBytes,
          PART_SIZE_BYTES,
          computeTotalParts(input.sizeBytes),
          input.lastModified,
          input.partialHash,
          `transfers/${userId}/${id}`,
          input.expiryHours,
          input.sha256Hex ?? null,
        ]
      );
      return { row: rows[0], status: 201 };
    });
  }

  const result = await start(data).catch(() => ({
    error: apiError(503, 'UNAVAILABLE', 'Could not reserve storage. Retry this upload.'),
  }));
  if ('error' in result) return result.error;
  const { row, status } = result;
  if (
    !['INITIATED', 'COMPLETING'].includes(row.status) ||
    row.upload_expires_at.getTime() <= Date.now() ||
    row.filename !== data.filename ||
    Number(row.declared_size) !== data.sizeBytes ||
    Number(row.file_last_modified) !== data.lastModified ||
    row.partial_hash !== data.partialHash ||
    row.expiry_hours !== data.expiryHours ||
    row.sha256_hex !== (data.sha256Hex ?? null)
  ) {
    return apiError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This request belongs to another file or a finished upload.'
    );
  }

  try {
    await initializeUpload(row);
  } catch {
    // The same key can safely retry a lost response. Uninitialized rows can also be resumed or canceled.
    return apiError(
      502,
      'STORAGE_UNAVAILABLE',
      'Storage did not respond. Resume this upload or cancel to free space.',
      { transferId: row.id }
    );
  }
  return NextResponse.json(
    {
      transferId: row.id,
      status: row.status,
      partSize: row.part_size,
      totalParts: row.total_parts,
      uploadExpiresAt: row.upload_expires_at,
    },
    { status, headers: { 'Cache-Control': 'private, no-store' } }
  );
}
