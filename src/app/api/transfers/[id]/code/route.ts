import { NextResponse } from 'next/server';
import { apiError, readJsonBody, requireSession } from '@/lib/api-utils';
import {
  computeCodeHmac,
  decryptShareCode,
  encryptShareCode,
  formatShareCode,
  generateShareCode,
  normalizeShareCode,
} from '@/lib/crypto';
import { getPool } from '@/lib/db';
import { isValidUuid } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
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

// Compare-and-swap keeps retries and stale tabs from silently replacing a newer code.
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireSession();
  if (auth.response) return auth.response;
  const { id } = await context.params;
  const missing = () => apiError(404, 'NOT_FOUND', 'Transfer not found.');
  if (!isValidUuid(id)) return missing();
  const body = await readJsonBody(request);
  const old = typeof body?.currentCode === 'string' && normalizeShareCode(body.currentCode);
  const userId = auth.session.user.id;
  const pool = getPool();
  const owner = await pool.query('SELECT id FROM transfers WHERE id=$1 AND user_id=$2', [id, userId]);
  if (!owner.rowCount) return missing();
  if (!old) return apiError(400, 'INVALID_INPUT', 'Open the current code first.');
  const current = owner.rows[0].id;
  const { normalized, formatted } = generateShareCode();
  const encrypted = encryptShareCode(normalized, current);
  const result = await pool.query(
    'UPDATE transfers SET code_hmac=$1, code_ciphertext=$2, code_iv=$3, code_auth_tag=$4 ' +
      "WHERE id=$5 AND user_id=$6 AND status='COMPLETED' AND expires_at > now() AND code_hmac=$7 " +
      'RETURNING expires_at',
    [
      computeCodeHmac(normalized),
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.authTag,
      current,
      userId,
      computeCodeHmac(old),
    ]
  );
  if (!result.rowCount)
    return apiError(409, 'CODE_CHANGED', 'This share ended or its code changed. Refresh History.');
  return NextResponse.json(
    { code: formatted, sharePath: '/s#' + formatted, expiresAt: result.rows[0].expires_at },
    { headers: { 'Cache-Control': 'private, no-store' } }
  );
}
