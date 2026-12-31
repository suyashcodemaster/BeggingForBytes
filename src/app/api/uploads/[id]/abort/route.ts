import { NextResponse } from 'next/server';
import { apiError, requireSession } from '@/lib/api-utils';
import { endTransfer } from '@/lib/cleanup';
import { isValidUuid } from '@/lib/validation';

export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireSession();
  if (auth.response) return auth.response;
  const { id } = await context.params;
  const result = isValidUuid(id) ? await endTransfer(id, auth.session.user.id, 'abort') : 'missing';
  if (result === 'missing') return apiError(404, 'NOT_FOUND', 'Transfer not found.');
  if (result === 'conflict')
    return apiError(409, 'CANNOT_ABORT', 'This upload has ended. Check your history.');
  if (result === 'incomplete') {
    return apiError(
      502,
      'STORAGE_UNAVAILABLE',
      'Cancellation incomplete. Retry to release your reserved space.'
    );
  }
  return NextResponse.json(
    { transferId: id, status: 'ABORTED' },
    { headers: { 'Cache-Control': 'private, no-store' } }
  );
}
