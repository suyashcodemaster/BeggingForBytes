import { NextResponse } from 'next/server';
import { apiError, readJsonBody } from '@/lib/api-utils';
import { computeCodeHmac, normalizeShareCode } from '@/lib/crypto';
import { getPool } from '@/lib/db';
import { presignR2GetObject } from '@/lib/r2';
import { checkRedeemRateLimit, recordRedeemFailure } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UNIFORM_NOT_FOUND_MESSAGE = 'This code is invalid, expired, or has been revoked.';

function uniformNotFound() {
  return apiError(404, 'INVALID_OR_EXPIRED_CODE', UNIFORM_NOT_FOUND_MESSAGE);
}

export async function POST(request: Request) {
  let rl;
  try {
    rl = await checkRedeemRateLimit(request);
  } catch {
    return apiError(500, 'INTERNAL_ERROR', 'Unable to verify rate limit.');
  }

  if (!rl.allowed) {
    return apiError(
      429,
      'RATE_LIMITED',
      'Too many redemption attempts. Please wait before trying again.',
      undefined,
      { 'Retry-After': String(rl.retryAfterSec) }
    );
  }

  const body = await readJsonBody(request);
  const normalized = normalizeShareCode(typeof body?.code === 'string' ? body.code : '');
  if (!normalized) {
    await recordRedeemFailure(rl.failBucketKey, rl.windowExpiresAt).catch(() => {});
    return uniformNotFound();
  }

  const codeHmac = computeCodeHmac(normalized);

  // Atomically increment download_count once per valid redemption (not per Range request).
  const res = await getPool().query<{
    id: string;
    filename: string;
    declared_size: string;
    sha256_hex: string;
    object_key: string;
    expires_at: Date;
  }>(
    `UPDATE transfers
     SET download_count = download_count + 1,
         last_redeemed_at = now()
     WHERE code_hmac = $1
       AND status = 'COMPLETED'
       AND expires_at > now()
     RETURNING id, filename, declared_size, sha256_hex, object_key, expires_at`,
    [codeHmac]
  );

  const row = res.rows[0];
  if (!row) {
    await recordRedeemFailure(rl.failBucketKey, rl.windowExpiresAt).catch(() => {});
    return uniformNotFound();
  }

  const expiresAtMs = new Date(row.expires_at).getTime();
  let downloadUrl: string;
  try {
    // Fallback 2: direct presigned R2 GET URL lasting until the share expires
    downloadUrl = await presignR2GetObject({
      objectKey: row.object_key,
      expiresAtMs,
    });
  } catch {
    return apiError(502, 'STORAGE_UNAVAILABLE', 'Unable to generate download link.');
  }

  return NextResponse.json(
    {
      transferId: row.id,
      filename: row.filename,
      sizeBytes: Number(row.declared_size),
      sha256Hex: row.sha256_hex,
      expiresAt: new Date(expiresAtMs).toISOString(),
      downloadUrl,
    },
    {
      status: 200,
      headers: { 'Cache-Control': 'private, no-store' },
    }
  );
}
