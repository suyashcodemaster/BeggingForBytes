import { NextResponse } from 'next/server';
import { apiError, readJsonBody } from '@/lib/api-utils';
import { computeCodeHmac, normalizeShareCode } from '@/lib/crypto';
import { presignR2GetObject } from '@/lib/r2';
import { redeemWithinLimit } from '@/lib/rate-limit';

export async function POST(request: Request) {
  const body = await readJsonBody(request);
  const normalized = normalizeShareCode(typeof body?.code === 'string' ? body.code : '');
  try {
    const { row, retryAfter } = await redeemWithinLimit(
      request,
      normalized ? computeCodeHmac(normalized) : null
    );
    if (!row.allowed) {
      return apiError(429, 'RATE_LIMITED', 'Too many attempts. Try again in a few minutes.', undefined, {
        'Retry-After': retryAfter,
      });
    }
    if (!row.id || row.expires_at.getTime() <= Date.now()) {
      return apiError(404, 'INVALID_OR_EXPIRED_CODE', 'This code is invalid, expired, or has been revoked.');
    }
    const downloadUrl = await presignR2GetObject({
      objectKey: row.object_key,
      expiresAtMs: row.expires_at.getTime(),
    });
    return NextResponse.json(
      {
        transferId: row.id,
        filename: row.filename,
        sizeBytes: Number(row.declared_size),
        sha256Hex: row.sha256_hex,
        expiresAt: row.expires_at,
        downloadUrl,
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch {
    return apiError(503, 'UNAVAILABLE', 'Could not check the code right now. Try again shortly.');
  }
}
