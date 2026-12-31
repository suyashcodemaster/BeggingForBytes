import { NextResponse } from 'next/server';
import { apiError, requireSession } from '@/lib/api-utils';
import { decryptShareCode, formatShareCode } from '@/lib/crypto';
import { getPool } from '@/lib/db';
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
    expires_at: Date | null;
    code_ciphertext: Buffer | null;
    code_iv: Buffer | null;
    code_auth_tag: Buffer | null;
  }>(
    `SELECT id, status, expires_at, code_ciphertext, code_iv, code_auth_tag
     FROM transfers
     WHERE id = $1 AND user_id = $2`,
    [id, userId]
  );

  const row = res.rows[0];
  if (!row) {
    return apiError(404, 'NOT_FOUND', 'Transfer not found.');
  }

  if (
    row.status !== 'COMPLETED' ||
    !row.expires_at ||
    new Date(row.expires_at).getTime() <= Date.now() ||
    !row.code_ciphertext ||
    !row.code_iv ||
    !row.code_auth_tag
  ) {
    return apiError(410, 'SHARE_NOT_ACTIVE', 'This sharing code is no longer active.');
  }

  const normalized = decryptShareCode(
    {
      ciphertext: row.code_ciphertext,
      iv: row.code_iv,
      authTag: row.code_auth_tag,
    },
    row.id
  );
  const code = formatShareCode(normalized);

  return NextResponse.json(
    {
      code,
      sharePath: `/s#${code}`,
      expiresAt: new Date(row.expires_at).toISOString(),
    },
    { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
  );
}
