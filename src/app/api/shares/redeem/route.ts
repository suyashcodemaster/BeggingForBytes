import { NextResponse } from 'next/server';
import { apiError, readJsonBody } from '@/lib/api-utils';
import { computeCodeHmac, normalizeShareCode } from '@/lib/crypto';
import { withTransaction } from '@/lib/db';
import { presignR2GetObject } from '@/lib/r2';
import { reserveAttempt } from '@/lib/rate-limit';

export async function POST(request: Request) {
  const body = await readJsonBody(request);
  const normalized = normalizeShareCode(typeof body?.code === 'string' ? body.code : '');
  try {
    return await withTransaction(async client => {
      const limit = await reserveAttempt(client, request);
      if (!limit.allowed) {
        return apiError(429, 'RATE_LIMITED', 'Too many attempts. Try again in a few minutes.',
          undefined, { 'Retry-After': limit.retryAfter });
      }

      const { rows: [row] } = await client.query<{
        id: string; filename: string; declared_size: string; sha256_hex: string;
        object_key: string; expires_at: Date;
      }>(
        `UPDATE transfers
         SET download_count = download_count + 1, last_redeemed_at = clock_timestamp()
         WHERE code_hmac = $1 AND status = 'COMPLETED'
           AND expires_at > clock_timestamp() + interval '1 second'
         RETURNING id, filename, declared_size, sha256_hex, object_key, expires_at`,
        [normalized ? computeCodeHmac(normalized) : null]
      );
      if (!row) {
        await limit.fail();
        return apiError(404, 'INVALID_OR_EXPIRED_CODE', 'This code is invalid, expired, or has been revoked.');
      }
      // Signing is local. Roll back the count if signing fails.
      const downloadUrl = await presignR2GetObject({
        objectKey: row.object_key, expiresAtMs: row.expires_at.getTime(),
      });
      return NextResponse.json({
        transferId: row.id, filename: row.filename, sizeBytes: Number(row.declared_size),
        sha256Hex: row.sha256_hex, expiresAt: row.expires_at, downloadUrl,
      }, { headers: { 'Cache-Control': 'private, no-store' } });
    });
  } catch {
    return apiError(503, 'UNAVAILABLE', 'Could not check the code right now. Try again shortly.');
  }
}
