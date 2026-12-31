import { NextResponse } from 'next/server';
import { apiError, requireSession } from '@/lib/api-utils';
import { getPool } from '@/lib/db';
import { getR2HttpStatus, isR2ErrorCode, listAllR2Parts } from '@/lib/r2';
import { isValidUuid } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireSession();
  if (auth.response) return auth.response;
  const userId = auth.session.user.id;

  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return apiError(404, 'NOT_FOUND', 'Transfer not found.');
  }

  const res = await getPool().query<{
    id: string;
    status: string;
    filename: string;
    idempotency_key: string;
    declared_size: string;
    part_size: number;
    total_parts: number;
    file_last_modified: string;
    partial_hash: string;
    sha256_hex: string | null;
    object_key: string;
    r2_upload_id: string | null;
    upload_expires_at: Date;
    expiry_hours: number;
  }>(
    `SELECT id, status, idempotency_key, filename, declared_size, part_size, total_parts,
            file_last_modified, partial_hash, sha256_hex, object_key, r2_upload_id,
            upload_expires_at, expiry_hours
     FROM transfers
     WHERE id = $1 AND user_id = $2`,
    [id, userId]
  );

  const row = res.rows[0];
  if (!row) {
    return apiError(404, 'NOT_FOUND', 'Transfer not found.');
  }

  // Fix 4: Include COMPLETING rows so the client can re-hash and call /complete again.
  if (row.status !== 'INITIATED' && row.status !== 'COMPLETING') {
    return apiError(409, 'UPLOAD_NOT_ACTIVE', 'This upload is no longer active.');
  }
  if (new Date(row.upload_expires_at).getTime() <= Date.now()) {
    return apiError(410, 'UPLOAD_SESSION_EXPIRED', 'This upload session has expired.');
  }

  let uploadedParts: Array<{ partNumber: number; etag: string; size: number }> = [];
  let uploadMissing = false;

  if (!row.r2_upload_id) {
    uploadMissing = true;
  } else {
    try {
      uploadedParts = await listAllR2Parts(row.object_key, row.r2_upload_id);
    } catch (err) {
      if (isR2ErrorCode(err, ['NoSuchUpload', 'NotFound']) || getR2HttpStatus(err) === 404) {
        // Might have completed at R2 before the HTTP response dropped (Fix 2).
        // Let the client re-hash & call /complete to reconcile via HeadObject.
        uploadMissing = true;
      } else {
        return apiError(502, 'STORAGE_UNAVAILABLE', 'Unable to list uploaded parts from storage.');
      }
    }
  }

  return NextResponse.json(
    {
      transferId: row.id,
      status: row.status,
      filename: row.filename,
      sizeBytes: Number(row.declared_size),
      partSize: row.part_size,
      totalParts: row.total_parts,
      lastModified: Number(row.file_last_modified),
      partialHash: row.partial_hash,
      sha256Hex: row.sha256_hex,
      expiryHours: row.expiry_hours,
      uploadExpiresAt: new Date(row.upload_expires_at).toISOString(),
      restartKey: !row.r2_upload_id && row.status === 'INITIATED' ? row.idempotency_key : undefined,
      uploadMissing,
      uploadedParts,
    },
    { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
  );
}
