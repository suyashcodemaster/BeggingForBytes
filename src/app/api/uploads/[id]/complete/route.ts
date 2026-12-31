import { NextResponse } from 'next/server';
import { apiError, readJsonBody, requireSession } from '@/lib/api-utils';
import {
  computeCodeHmac,
  computeCompositeEtag,
  decryptShareCode,
  encryptShareCode,
  formatShareCode,
  generateShareCode,
  stripQuotes,
} from '@/lib/crypto';
import { getPool, withTransaction } from '@/lib/db';
import { commitReservedToUsedLocked, lockQuotaLedgers } from '@/lib/quota';
import {
  completeR2MultipartUpload,
  getR2HttpStatus,
  headR2Object,
  isR2ErrorCode,
  listAllR2Parts,
} from '@/lib/r2';
import { checkParts } from '@/lib/verify-parts';
import { isValidUuid, validateCompleteBody } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface TransferRow {
  id: string;
  user_id: string;
  status: string;
  declared_size: string;
  total_parts: number;
  object_key: string;
  r2_upload_id: string | null;
  write_id: string;
  expiry_hours: number;
  upload_expires_at: Date;
  expires_at: Date | null;
  sha256_hex: string | null;
  code_ciphertext: Buffer | null;
  code_iv: Buffer | null;
  code_auth_tag: Buffer | null;
}

function buildCompletedResponse(row: {
  id: string;
  sha256_hex: string | null;
  expires_at: Date | null;
  code_ciphertext: Buffer | null;
  code_iv: Buffer | null;
  code_auth_tag: Buffer | null;
}) {
  if (
    !row.expires_at ||
    new Date(row.expires_at).getTime() <= Date.now() ||
    !row.code_ciphertext ||
    !row.code_iv ||
    !row.code_auth_tag
  ) {
    return apiError(409, 'SHARE_ALREADY_ENDED', 'This transfer has already expired or been revoked.');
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
      transferId: row.id,
      status: 'COMPLETED',
      code,
      sharePath: `/s#${code}`,
      sha256Hex: row.sha256_hex,
      expiresAt: new Date(row.expires_at).toISOString(),
    },
    { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
  );
}

const fields = `id, user_id, status, declared_size, total_parts, object_key, r2_upload_id,
  write_id, expiry_hours, upload_expires_at, expires_at, sha256_hex, code_ciphertext, code_iv, code_auth_tag`;
const select = `SELECT ${fields} FROM transfers WHERE id = $1 AND user_id = $2`;

function missingUpload(error: unknown) {
  return isR2ErrorCode(error, ['NoSuchUpload', 'NotFound']) || getR2HttpStatus(error) === 404;
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireSession();
  if (auth.response) return auth.response;
  const { id } = await context.params;
  if (!isValidUuid(id)) return apiError(404, 'NOT_FOUND', 'Transfer not found.');

  const userId = auth.session.user.id;
  const pool = getPool();
  const key = [id, userId];
  const {
    rows: [transfer],
  } = await pool.query<TransferRow>(select, key);
  if (!transfer) return apiError(404, 'NOT_FOUND', 'Transfer not found.');
  if (transfer.status === 'COMPLETED') return buildCompletedResponse(transfer);
  const inactive = () => apiError(409, 'UPLOAD_NOT_ACTIVE', 'This upload is no longer active.');
  if (!['INITIATED', 'COMPLETING'].includes(transfer.status)) return inactive();
  if (transfer.upload_expires_at.getTime() <= Date.now()) {
    return apiError(410, 'UPLOAD_SESSION_EXPIRED', 'This upload session has expired.');
  }

  const { sha256Hex, parts, error } = validateCompleteBody(await readJsonBody(request), transfer.total_parts);
  if (!sha256Hex || !parts) return apiError(400, 'INVALID_INPUT', error ?? 'Invalid completion request.');
  if (transfer.sha256_hex && transfer.sha256_hex !== sha256Hex) {
    return apiError(422, 'FILE_MISMATCH', 'Please resume with the original file.');
  }
  const expectedComposite = computeCompositeEtag(parts.map((part) => part.md5Hex));
  const size = Number(transfer.declared_size);
  const { object_key: objectKey, r2_upload_id: uploadId } = transfer;
  if (!uploadId) return apiError(409, 'UPLOAD_NOT_INITIALIZED', 'Resume this upload to initialize storage.');

  try {
    let existing = false;
    try {
      const listed = await listAllR2Parts(objectKey, uploadId);
      const details = checkParts(parts, listed, size);
      // Never demote another request's COMPLETING state on a stale or invalid retry.
      if (details)
        return apiError(422, 'INTEGRITY_CHECK_FAILED', 'Retry the missing or damaged parts.', details);
    } catch (err) {
      if (!missingUpload(err)) throw err;
      existing = true;
    }

    // Persist intent across a crash, then serialize assembly against abort/expiry
    // using only this transfer lock. Never hold the global quota lock during R2 I/O.
    if (transfer.status === 'INITIATED') {
      await pool.query(
        `UPDATE transfers SET status = 'COMPLETING'
         WHERE id=$1 AND user_id=$2 AND status='INITIATED' AND upload_expires_at > now()`,
        key
      );
    }
    const response = await withTransaction(async (client) => {
      const {
        rows: [current],
      } = await client.query<TransferRow>(select + ' FOR UPDATE', key);
      if (current?.status === 'COMPLETED') return buildCompletedResponse(current);
      if (current?.status !== 'COMPLETING' || current.upload_expires_at.getTime() <= Date.now())
        return inactive();

      if (!existing) {
        try {
          const etag = await completeR2MultipartUpload({ objectKey, uploadId, parts });
          if (etag === expectedComposite) return;
        } catch (err) {
          if (
            !missingUpload(err) &&
            getR2HttpStatus(err) !== 412 &&
            !isR2ErrorCode(err, ['PreconditionFailed'])
          )
            throw err;
        }
      }

      const head = await headR2Object(objectKey);
      if (
        !head.exists ||
        head.writeId !== current.write_id ||
        head.contentLength !== size ||
        stripQuotes(head.etag) !== expectedComposite
      ) {
        return apiError(
          422,
          'INTEGRITY_CHECK_FAILED',
          'The stored file could not be verified. Re-select the original file or cancel this upload.'
        );
      }
    });
    if (response) return response;
  } catch {
    return apiError(502, 'STORAGE_UNAVAILABLE', 'Storage did not confirm completion. Retry verification.');
  }

  // Phase D (Fix 3): Final atomic transaction with fixed lock order.
  // Re-check status under row lock: ONLY COMPLETING moves quota and mints a code;
  // COMPLETED returns the existing code without modifying quota or overwriting the code.
  type PhaseDResult =
    | { kind: 'completed_now'; row: TransferRow }
    | { kind: 'already_completed'; row: TransferRow }
    | { kind: 'not_completing' };

  const phaseD: PhaseDResult = await withTransaction(async (client) => {
    await lockQuotaLedgers(client, userId);

    const lockedRes = await client.query<TransferRow>(
      `SELECT id, user_id, status, declared_size, total_parts, object_key, r2_upload_id,
              write_id, expiry_hours, upload_expires_at, expires_at, sha256_hex,
              code_ciphertext, code_iv, code_auth_tag
       FROM transfers
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [transfer.id, userId]
    );
    const locked = lockedRes.rows[0];
    if (!locked) {
      return { kind: 'not_completing' };
    }
    if (locked.status === 'COMPLETED') {
      return { kind: 'already_completed', row: locked };
    }
    if (locked.status !== 'COMPLETING' || locked.upload_expires_at.getTime() <= Date.now()) {
      return { kind: 'not_completing' };
    }

    await commitReservedToUsedLocked(client, userId, Number(locked.declared_size));

    let updatedRow: TransferRow | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { normalized } = generateShareCode();
      const codeHmac = computeCodeHmac(normalized);
      const encrypted = encryptShareCode(normalized, locked.id);

      await client.query('SAVEPOINT sp_code_mint');
      try {
        const uRes = await client.query<TransferRow>(
          `UPDATE transfers
           SET status = 'COMPLETED',
               sha256_hex = $1,
               composite_etag = $2,
               r2_upload_id = NULL,
               code_hmac = $3,
               code_ciphertext = $4,
               code_iv = $5,
               code_auth_tag = $6,
               completed_at = now(),
               expires_at = now() + (expiry_hours || ' hours')::interval
           WHERE id = $7
           RETURNING id, user_id, status, declared_size, total_parts, object_key, r2_upload_id,
                     write_id, expiry_hours, upload_expires_at, expires_at, sha256_hex,
                     code_ciphertext, code_iv, code_auth_tag`,
          [
            sha256Hex,
            expectedComposite,
            codeHmac,
            encrypted.ciphertext,
            encrypted.iv,
            encrypted.authTag,
            locked.id,
          ]
        );
        await client.query('RELEASE SAVEPOINT sp_code_mint');
        updatedRow = uRes.rows[0];
        break;
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505' && attempt < 2) {
          await client.query('ROLLBACK TO SAVEPOINT sp_code_mint');
          continue;
        }
        throw err;
      }
    }

    if (!updatedRow) {
      throw new Error('Failed to generate unique sharing code.');
    }
    return { kind: 'completed_now', row: updatedRow };
  });

  if (phaseD.kind === 'not_completing') {
    return apiError(409, 'UPLOAD_NOT_ACTIVE', 'This upload state changed while finalizing.');
  }

  return buildCompletedResponse(phaseD.row);
}
