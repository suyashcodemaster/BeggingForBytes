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
import { commitReservedToUsedLocked, lockQuotaLedgers, releaseReservedLocked } from '@/lib/quota';
import {
  completeR2MultipartUpload,
  deleteR2Object,
  getR2HttpStatus,
  headR2Object,
  isR2ErrorCode,
  listAllR2Parts,
  type R2ListedPart,
} from '@/lib/r2';
import { computeExpectedPartLength, isValidUuid, validateCompleteBody } from '@/lib/validation';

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

async function headMatchesUpload(params: {
  objectKey: string;
  writeId: string;
  declaredSize: number;
  expectedComposite: string;
}): Promise<{ matched: boolean; exists: boolean; actualEtag?: string }> {
  const head = await headR2Object(params.objectKey);
  if (!head.exists) {
    return { matched: false, exists: false };
  }
  const actualEtag = stripQuotes(head.etag);
  const matched =
    head.writeId === params.writeId &&
    head.contentLength === params.declaredSize &&
    actualEtag === params.expectedComposite.toLowerCase();
  return { matched, exists: true, actualEtag };
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireSession();
  if (auth.response) return auth.response;
  const userId = auth.session.user.id;

  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return apiError(404, 'NOT_FOUND', 'Transfer not found.');
  }

  const body = await readJsonBody(request);
  const pool = getPool();

  // Phase A: Lock transfer row, validate state, transition INITIATED -> COMPLETING
  type PhaseAResult =
    | { kind: 'error'; response: NextResponse }
    | { kind: 'already_completed'; row: TransferRow }
    | { kind: 'proceed'; row: TransferRow };

  const phaseA: PhaseAResult = await withTransaction(async (client) => {
    const tRes = await client.query<TransferRow>(
      `SELECT id, user_id, status, declared_size, total_parts, object_key, r2_upload_id,
              write_id, expiry_hours, upload_expires_at, expires_at, sha256_hex,
              code_ciphertext, code_iv, code_auth_tag
       FROM transfers
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [id, userId]
    );
    const row = tRes.rows[0];
    if (!row) {
      return { kind: 'error', response: apiError(404, 'NOT_FOUND', 'Transfer not found.') };
    }
    if (row.status === 'COMPLETED') {
      return { kind: 'already_completed', row };
    }
    if (row.status !== 'INITIATED' && row.status !== 'COMPLETING') {
      return {
        kind: 'error',
        response: apiError(409, 'UPLOAD_NOT_ACTIVE', 'This upload is no longer active.'),
      };
    }
    if (new Date(row.upload_expires_at).getTime() <= Date.now()) {
      return {
        kind: 'error',
        response: apiError(410, 'UPLOAD_SESSION_EXPIRED', 'This upload session has expired.'),
      };
    }

    if (row.status === 'INITIATED') {
      await client.query(`UPDATE transfers SET status = 'COMPLETING' WHERE id = $1`, [row.id]);
      row.status = 'COMPLETING';
    }
    return { kind: 'proceed', row };
  });

  if (phaseA.kind === 'error') return phaseA.response;
  if (phaseA.kind === 'already_completed') return buildCompletedResponse(phaseA.row);

  const transfer = phaseA.row;
  const declaredSize = Number(transfer.declared_size);

  const validated = validateCompleteBody(body, transfer.total_parts);
  if (!validated.sha256Hex || !validated.parts) {
    // Keep upload open (Fix 5: bad input never aborts the R2 multipart upload)
    await pool.query(
      `UPDATE transfers SET status = 'INITIATED' WHERE id = $1 AND status = 'COMPLETING'`,
      [transfer.id]
    );
    return apiError(400, 'INVALID_INPUT', validated.error ?? 'Invalid completion payload.');
  }

  const { sha256Hex, parts: clientParts } = validated;
  const expectedComposite = computeCompositeEtag(clientParts.map((p) => p.md5Hex));

  let actualComposite = '';
  let alreadyFinalizedAtR2 = false;

  // Phase B: Verify ListParts against client MD5s & sizes (Fix 2 + Fix 5)
  if (!transfer.r2_upload_id) {
    const check = await headMatchesUpload({
      objectKey: transfer.object_key,
      writeId: transfer.write_id,
      declaredSize,
      expectedComposite,
    }).catch(() => null);
    if (!check) {
      return apiError(502, 'STORAGE_UNAVAILABLE', 'Unable to verify uploaded object in storage.');
    }
    if (check.matched) {
      actualComposite = check.actualEtag!;
      alreadyFinalizedAtR2 = true;
    } else {
      return apiError(409, 'UPLOAD_NOT_INITIALIZED', 'Multipart upload was not initialized.');
    }
  } else {
    let r2Parts: R2ListedPart[] = [];
    try {
      r2Parts = await listAllR2Parts(transfer.object_key, transfer.r2_upload_id);
    } catch (err) {
      if (isR2ErrorCode(err, ['NoSuchUpload', 'NotFound']) || getR2HttpStatus(err) === 404) {
        // Fix 2: Check if a concurrent /complete already finished or a previous attempt timed out.
        const currentDb = await pool.query<TransferRow>(
          `SELECT id, user_id, status, declared_size, total_parts, object_key, r2_upload_id,
                  write_id, expiry_hours, upload_expires_at, expires_at, sha256_hex,
                  code_ciphertext, code_iv, code_auth_tag
           FROM transfers
           WHERE id = $1 AND user_id = $2`,
          [transfer.id, userId]
        );
        if (currentDb.rows[0]?.status === 'COMPLETED') {
          return buildCompletedResponse(currentDb.rows[0]);
        }

        const check = await headMatchesUpload({
          objectKey: transfer.object_key,
          writeId: transfer.write_id,
          declaredSize,
          expectedComposite,
        }).catch(() => null);
        if (!check) {
          return apiError(502, 'STORAGE_UNAVAILABLE', 'Unable to verify uploaded object after retry.');
        }
        if (check.matched) {
          actualComposite = check.actualEtag!;
          alreadyFinalizedAtR2 = true;
        } else {
          return apiError(
            422,
            'INTEGRITY_CHECK_FAILED',
            'Multipart upload no longer exists in storage and the final object did not match expected write-id, size, and composite ETag.'
          );
        }
      } else {
        return apiError(502, 'STORAGE_UNAVAILABLE', 'Unable to verify uploaded parts from storage.');
      }
    }

    if (!alreadyFinalizedAtR2) {
      const r2ByPart = new Map(r2Parts.map((p) => [p.partNumber, p]));
      const missingParts: number[] = [];
      const badParts: Array<{
        partNumber: number;
        reason: 'SIZE_MISMATCH' | 'ETAG_MISMATCH';
        expectedSize: number;
        actualSize: number;
      }> = [];
      let totalSize = 0;

      for (const cp of clientParts) {
        const expectedSize = computeExpectedPartLength(declaredSize, transfer.total_parts, cp.partNumber);
        const rp = r2ByPart.get(cp.partNumber);
        if (!rp) {
          missingParts.push(cp.partNumber);
          continue;
        }
        totalSize += rp.size;
        if (rp.size !== expectedSize) {
          badParts.push({
            partNumber: cp.partNumber,
            reason: 'SIZE_MISMATCH',
            expectedSize,
            actualSize: rp.size,
          });
        } else if (stripQuotes(rp.etag) !== cp.md5Hex.toLowerCase()) {
          badParts.push({
            partNumber: cp.partNumber,
            reason: 'ETAG_MISMATCH',
            expectedSize,
            actualSize: rp.size,
          });
        }
      }

      const unexpectedExtraParts = r2Parts
        .filter((rp) => rp.partNumber < 1 || rp.partNumber > transfer.total_parts)
        .map((rp) => rp.partNumber);

      if (
        missingParts.length > 0 ||
        badParts.length > 0 ||
        unexpectedExtraParts.length > 0 ||
        totalSize !== declaredSize
      ) {
        // Fix 5: Do NOT abort the multipart upload! Reset to INITIATED so client re-uploads ONLY bad/missing parts.
        await pool.query(
          `UPDATE transfers SET status = 'INITIATED' WHERE id = $1 AND status = 'COMPLETING'`,
          [transfer.id]
        );
        return apiError(
          422,
          'INTEGRITY_CHECK_FAILED',
          'One or more parts are missing or failed size/MD5 verification. Re-upload only the affected parts.',
          {
            missingParts,
            badParts,
            unexpectedExtraParts,
            totalActualBytes: totalSize,
            totalExpectedBytes: declaredSize,
          }
        );
      }

      // Phase C: CompleteMultipartUpload with If-None-Match: *
      try {
        actualComposite = await completeR2MultipartUpload({
          objectKey: transfer.object_key,
          uploadId: transfer.r2_upload_id,
          parts: clientParts,
        });
      } catch (err) {
        const httpStatus = getR2HttpStatus(err);
        if (
          isR2ErrorCode(err, ['NoSuchUpload', 'PreconditionFailed', 'NotFound']) ||
          httpStatus === 404 ||
          httpStatus === 412
        ) {
          // Concurrent completion or timed-out prior attempt (Fix 2)
          const currentDb = await pool.query<TransferRow>(
            `SELECT id, user_id, status, declared_size, total_parts, object_key, r2_upload_id,
                    write_id, expiry_hours, upload_expires_at, expires_at, sha256_hex,
                    code_ciphertext, code_iv, code_auth_tag
             FROM transfers
             WHERE id = $1 AND user_id = $2`,
            [transfer.id, userId]
          );
          if (currentDb.rows[0]?.status === 'COMPLETED') {
            return buildCompletedResponse(currentDb.rows[0]);
          }

          const check = await headMatchesUpload({
            objectKey: transfer.object_key,
            writeId: transfer.write_id,
            declaredSize,
            expectedComposite,
          }).catch(() => null);
          if (!check) {
            return apiError(502, 'STORAGE_UNAVAILABLE', 'Storage timed out during completion reconciliation.');
          }
          if (!check.matched) {
            return apiError(
              422,
              'COMPOSITE_ETAG_MISMATCH',
              'Object in storage failed write-id, size, or composite ETag verification.'
            );
          }
          actualComposite = check.actualEtag!;
        } else {
          return apiError(502, 'STORAGE_UNAVAILABLE', 'Object storage failed to assemble the uploaded parts.');
        }
      }

      if (actualComposite !== expectedComposite.toLowerCase()) {
        // Delete only when we know we just created this object, then fail & release reserved quota.
        try {
          await deleteR2Object(transfer.object_key);
          await withTransaction(async (client) => {
            await lockQuotaLedgers(client, userId);
            const cur = await client.query<{ status: string; quota_released_at: Date | null }>(
              `SELECT status, quota_released_at FROM transfers WHERE id = $1 FOR UPDATE`,
              [transfer.id]
            );
            if (cur.rows[0]?.status === 'COMPLETING' && cur.rows[0].quota_released_at === null) {
              await releaseReservedLocked(client, userId, declaredSize);
              await client.query(
                `UPDATE transfers
                 SET status = 'FAILED',
                     r2_upload_id = NULL,
                     object_deleted_at = now(),
                     quota_released_at = now()
                 WHERE id = $1`,
                [transfer.id]
              );
            }
          });
        } catch {
          await pool.query(
            `UPDATE transfers SET status = 'FAILED', r2_upload_id = NULL WHERE id = $1 AND status = 'COMPLETING'`,
            [transfer.id]
          );
        }
        return apiError(
          422,
          'COMPOSITE_ETAG_MISMATCH',
          'Assembled object ETag did not match expected composite MD5.'
        );
      }
    }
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
    if (locked.status !== 'COMPLETING') {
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
            actualComposite,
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
