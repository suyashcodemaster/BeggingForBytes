import { NextResponse } from 'next/server';
import { apiError, requireSession } from '@/lib/api-utils';
import { withTransaction } from '@/lib/db';
import { lockQuotaLedgers, releaseUsedLocked } from '@/lib/quota';
import { deleteR2Object } from '@/lib/r2';
import { isValidUuid } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Revoke override (Fallback 2):
 * 1. Update DB to REVOKED first (and erase encrypted code) so new redemptions stop immediately.
 * 2. Delete the object from R2.
 * 3. Report 200 success ONLY after R2 deletion is confirmed and quota is released.
 *    Otherwise return 502 REVOKE_INCOMPLETE so UI displays "Revoke incomplete" with Retry.
 */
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

  type PhaseA =
    | { kind: 'error'; response: NextResponse }
    | { kind: 'already_complete' }
    | { kind: 'proceed'; objectKey: string; declaredSize: number; objectAlreadyDeleted: boolean };

  const phaseA: PhaseA = await withTransaction(async (client) => {
    const tRes = await client.query<{
      id: string;
      status: string;
      declared_size: string;
      object_key: string;
      object_deleted_at: Date | null;
      quota_released_at: Date | null;
    }>(
      `SELECT id, status, declared_size, object_key, object_deleted_at, quota_released_at
       FROM transfers
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [id, userId]
    );
    const row = tRes.rows[0];
    if (!row) {
      return { kind: 'error', response: apiError(404, 'NOT_FOUND', 'Transfer not found.') };
    }

    if (row.status === 'REVOKED' && row.object_deleted_at && row.quota_released_at) {
      return { kind: 'already_complete' };
    }

    if (row.status !== 'COMPLETED' && row.status !== 'REVOKED') {
      return {
        kind: 'error',
        response: apiError(409, 'CANNOT_REVOKE', 'Only completed shares can be revoked.'),
      };
    }

    // DB update FIRST: block redeem/re-copy immediately and wipe encrypted code copy.
    await client.query(
      `UPDATE transfers
       SET status = 'REVOKED',
           revoked_at = COALESCE(revoked_at, now()),
           code_ciphertext = NULL,
           code_iv = NULL,
           code_auth_tag = NULL
       WHERE id = $1`,
      [row.id]
    );

    return {
      kind: 'proceed',
      objectKey: row.object_key,
      declaredSize: Number(row.declared_size),
      objectAlreadyDeleted: Boolean(row.object_deleted_at),
    };
  });

  if (phaseA.kind === 'error') return phaseA.response;
  if (phaseA.kind === 'already_complete') {
    return NextResponse.json(
      { transferId: id, status: 'REVOKED', storageReclaimed: true, revokeIncomplete: false },
      { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  // Delete object at R2 — only report success after deletion is confirmed
  if (!phaseA.objectAlreadyDeleted) {
    try {
      await deleteR2Object(phaseA.objectKey);
    } catch {
      return apiError(
        502,
        'REVOKE_INCOMPLETE',
        'Access code was revoked, but storage deletion could not be confirmed yet. Retry to finish revocation.',
        {
          transferId: id,
          status: 'REVOKED',
          storageReclaimed: false,
          revokeIncomplete: true,
        }
      );
    }
  }

  // Confirmed deleted — atomically release used_bytes once (fixed lock order)
  await withTransaction(async (client) => {
    await lockQuotaLedgers(client, userId);
    const tRes = await client.query<{
      status: string;
      completed_at: Date | null;
      quota_released_at: Date | null;
    }>(
      `SELECT status, completed_at, quota_released_at
       FROM transfers
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [id, userId]
    );
    const current = tRes.rows[0];
    if (!current || current.status !== 'REVOKED') return;

    if (current.quota_released_at === null && current.completed_at !== null) {
      await releaseUsedLocked(client, userId, phaseA.declaredSize);
    }
    await client.query(
      `UPDATE transfers
       SET object_deleted_at = COALESCE(object_deleted_at, now()),
           quota_released_at = COALESCE(quota_released_at, now())
       WHERE id = $1`,
      [id]
    );
  });

  return NextResponse.json(
    { transferId: id, status: 'REVOKED', storageReclaimed: true, revokeIncomplete: false },
    { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
  );
}
