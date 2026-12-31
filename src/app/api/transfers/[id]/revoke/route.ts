import { NextResponse } from 'next/server';
import { apiError, requireSession } from '@/lib/api-utils';
import { endTransfer } from '@/lib/cleanup';
import { isValidUuid } from '@/lib/validation';

export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireSession();
  if (auth.response) return auth.response;
  const { id } = await context.params;
  const result = isValidUuid(id) ? await endTransfer(id, auth.session.user.id, 'revoke') : 'missing';
  if (result === 'missing') return apiError(404, 'NOT_FOUND', 'Transfer not found.');
  if (result === 'conflict') return apiError(409, 'CANNOT_REVOKE', 'Only completed shares can be revoked.');
  if (result === 'incomplete') {
    return apiError(
      502,
      'REVOKE_INCOMPLETE',
      'The code is disabled. Existing downloads may still work. Retry to confirm deletion.',
      { transferId: id, status: 'REVOKED', storageReclaimed: false, revokeIncomplete: true }
    );
  }
  return NextResponse.json(
    { transferId: id, status: 'REVOKED', storageReclaimed: true, revokeIncomplete: false },
    { headers: { 'Cache-Control': 'private, no-store' } }
  );
}
