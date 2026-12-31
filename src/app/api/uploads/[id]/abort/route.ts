import { NextResponse } from 'next/server';
import { apiError, requireSession } from '@/lib/api-utils';
import { withTransaction } from '@/lib/db';
import { lockQuotaLedgers, releaseReservedLocked } from '@/lib/quota';
import { abortR2MultipartUpload } from '@/lib/r2';
import { isValidUuid } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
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

  // Phase A: lock row and mark ABORTING (commit before R2 call)
  type PhaseA =
    | { kind: 'error'; response: NextResponse }
    | { kind: 'already_aborted' }
    | { kind: 'proceed'; objectKey: string; r2UploadId: string | null; declaredSize: number };

  const phaseA: PhaseA = await withTransaction(async (client) => {
    const tRes = await client.query<{
      id: string;
      status: string;
      declared_size: string;
      object_key: string;
      r2_upload_id: string | null;
    }>(
      `SELECT id, status, declared_size, object_key, r2_upload_id
       FROM transfers
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [id, userId]
    );
    const row = tRes.rows[0];
    if (!row) {
      return { kind: 'error', response: apiError(404, 'NOT_FOUND', 'Transfer not found.') };
    }
    if (row.status === 'ABORTED') {
      return { kind: 'already_aborted' };
    }
    if (!['INITIATED', 'COMPLETING', 'ABORTING'].includes(row.status)) {
      return {
        kind: 'error',
        response: apiError(409, 'CANNOT_ABORT', 'Only active uploads can be aborted.'),
      };
    }

    if (row.status !== 'ABORTING') {
      await client.query(`UPDATE transfers SET status = 'ABORTING' WHERE id = $1`, [row.id]);
    }
    return {
      kind: 'proceed',
      objectKey: row.object_key,
      r2UploadId: row.r2_upload_id,
      declaredSize: Number(row.declared_size),
    };
  });

  if (phaseA.kind === 'error') return phaseA.response;
  if (phaseA.kind === 'already_aborted') {
    return NextResponse.json(
      { transferId: id, status: 'ABORTED' },
      { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  // Phase B: Abort at R2 first (quota released ONLY after R2 confirms)
  if (phaseA.r2UploadId) {
    try {
      await abortR2MultipartUpload(phaseA.objectKey, phaseA.r2UploadId);
    } catch {
      return apiError(
        502,
        'STORAGE_UNAVAILABLE',
        'Could not confirm upload cancellation in storage. Reserved quota remains held until retry or cleanup.'
      );
    }
  }

  // Phase C: Atomic quota release (fixed lock order: global_quota -> user_quotas -> transfers)
  await withTransaction(async (client) => {
    await lockQuotaLedgers(client, userId);
    const tRes = await client.query<{
      status: string;
      quota_released_at: Date | null;
      completed_at: Date | null;
    }>(
      `SELECT status, quota_released_at, completed_at
       FROM transfers
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [id, userId]
    );
    const current = tRes.rows[0];
    if (!current || current.status !== 'ABORTING') {
      return;
    }
    if (current.quota_released_at === null && current.completed_at === null) {
      await releaseReservedLocked(client, userId, phaseA.declaredSize);
    }
    await client.query(
      `UPDATE transfers
       SET status = 'ABORTED',
           r2_upload_id = NULL,
           aborted_at = COALESCE(aborted_at, now()),
           quota_released_at = COALESCE(quota_released_at, now())
       WHERE id = $1`,
      [id]
    );
  });

  return NextResponse.json(
    { transferId: id, status: 'ABORTED' },
    { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
  );
}
