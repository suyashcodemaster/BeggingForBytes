import { NextResponse } from 'next/server';
import { apiError, readJsonBody, requireSession } from '@/lib/api-utils';
import { getPool } from '@/lib/db';
import { presignR2UploadPart } from '@/lib/r2';
import {
  computeExpectedPartLength,
  getPresignLimitForParts,
  isValidUuid,
  validateSignPartsBody,
} from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireSession();
  if (auth.response) return auth.response;
  const userId = auth.session.user.id;

  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return apiError(404, 'NOT_FOUND', 'Transfer not found.');
  }

  const body = await readJsonBody(request);
  const pool = getPool();

  const rowRes = await pool.query<{
    id: string;
    status: string;
    declared_size: string;
    total_parts: number;
    object_key: string;
    r2_upload_id: string | null;
    upload_expires_at: Date;
    presign_calls_count: number;
  }>(
    `SELECT id, status, declared_size, total_parts, object_key, r2_upload_id,
            upload_expires_at, presign_calls_count
     FROM transfers
     WHERE id = $1 AND user_id = $2`,
    [id, userId]
  );

  const row = rowRes.rows[0];
  if (!row) {
    return apiError(404, 'NOT_FOUND', 'Transfer not found.');
  }
  if (row.status !== 'INITIATED' && row.status !== 'COMPLETING') {
    return apiError(409, 'UPLOAD_NOT_ACTIVE', 'This upload is no longer active.');
  }
  if (new Date(row.upload_expires_at).getTime() <= Date.now()) {
    return apiError(410, 'UPLOAD_SESSION_EXPIRED', 'This upload session has expired.');
  }
  if (!row.r2_upload_id) {
    return apiError(409, 'UPLOAD_NOT_INITIALIZED', 'Multipart upload is not initialized yet. Retry /start.');
  }

  // Fix 6: 1..3 unique part numbers per sign request
  const validated = validateSignPartsBody(body, row.total_parts);
  if (!validated.partNumbers) {
    return apiError(400, 'INVALID_PART_NUMBERS', validated.error ?? 'Invalid partNumbers.');
  }
  const partNumbers = validated.partNumbers;
  const maxAllowed = getPresignLimitForParts(row.total_parts); // Fix 6: total_parts * 10 + 50

  // Atomic check-and-increment for presign limit
  const incRes = await pool.query(
    `UPDATE transfers
     SET presign_calls_count = presign_calls_count + $1
     WHERE id = $2
       AND user_id = $3
       AND status IN ('INITIATED', 'COMPLETING')
       AND upload_expires_at > now() AND quota_released_at IS NULL
       AND presign_calls_count + $1 <= $4
     RETURNING presign_calls_count`,
    [partNumbers.length, row.id, userId, maxAllowed]
  );

  if (incRes.rowCount === 0) {
    return apiError(
      429,
      'PRESIGN_LIMIT_EXCEEDED',
      `Presigned URL limit (${maxAllowed}) reached for this transfer.`
    );
  }

  const declaredSize = Number(row.declared_size);
  const urls = await Promise.all(
    partNumbers.map(async (partNumber) => {
      const contentLength = computeExpectedPartLength(declaredSize, row.total_parts, partNumber);
      const signed = await presignR2UploadPart({
        objectKey: row.object_key,
        uploadId: row.r2_upload_id!,
        partNumber,
        contentLength,
      });
      return {
        partNumber,
        url: signed.url,
        contentLength,
        expiresAt: signed.expiresAt,
      };
    })
  );

  return NextResponse.json(
    { urls },
    { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
  );
}
