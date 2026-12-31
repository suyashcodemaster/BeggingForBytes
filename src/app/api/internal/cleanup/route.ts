import { NextResponse } from 'next/server';
import { apiError } from '@/lib/api-utils';
import { runCleanup } from '@/lib/cleanup';
import { constantTimeEqualString } from '@/lib/crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Fallback 2 daily cleanup cron endpoint (Vercel Hobby invokes cron routes via GET).
 * Protected strictly by Authorization: Bearer ${CRON_SECRET}.
 */
export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return apiError(500, 'CRON_SECRET_MISSING', 'Cleanup endpoint is not configured.');
  }

  const authHeader = request.headers.get('authorization') ?? '';
  const expected = `Bearer ${cronSecret}`;
  if (!constantTimeEqualString(authHeader, expected)) {
    return apiError(401, 'UNAUTHORIZED', 'Invalid authorization token.');
  }

  const summary = await runCleanup({ limit: 100 });
  return NextResponse.json(
    { ok: summary.errors === 0, ...summary },
    { status: summary.errors ? 503 : 200, headers: { 'Cache-Control': 'private, no-store' } }
  );
}
