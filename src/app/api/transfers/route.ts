import { NextResponse } from 'next/server';
import { apiError, readJsonBody, requireSession } from '@/lib/api-utils';
import { getPool } from '@/lib/db';
import {
  isValidUuid,
  MAX_CONCURRENT_UPLOADS,
  USER_DAILY_LIMIT_BYTES,
  USER_STORAGE_LIMIT_BYTES,
} from '@/lib/validation';

export async function GET(request: Request) {
  return list({ filter: new URL(request.url).searchParams.get('pending') === '1' ? 'pending' : 'all' });
}

// Keep filename searches out of URL logs. Pagination uses the exact database timestamp and ID.
export async function POST(request: Request) {
  return list(await readJsonBody(request));
}

async function list(input: Record<string, unknown> | null) {
  const auth = await requireSession();
  if (auth.response) return auth.response;
  const { cursor, search = '', filter = 'all' } = input ?? {};
  if (
    !input ||
    (cursor != null && !isValidUuid(cursor)) ||
    typeof search !== 'string' ||
    search.length > 255 ||
    search.includes('\0') ||
    typeof filter !== 'string' ||
    !['pending', 'all', 'active', 'ended', 'attention'].includes(filter)
  ) {
    return apiError(400, 'INVALID_INPUT', 'Invalid history filters.');
  }
  const pool = getPool();
  const userId = auth.session.user.id;
  const limit = filter === 'pending' ? MAX_CONCURRENT_UPLOADS : 25;

  const [transfersRes, quotaRes, dailyRes] = await Promise.all([
    pool.query(
      `SELECT
         id, filename, declared_size, total_parts, status,
         expiry_hours, sha256_hex, download_count, last_redeemed_at,
         created_at, upload_expires_at, completed_at, expires_at,
         revoked_at, aborted_at, object_deleted_at, quota_released_at,
         (code_ciphertext IS NOT NULL AND status = 'COMPLETED' AND expires_at > now()) AS has_active_code
       FROM transfers
       WHERE user_id = $1
         AND ($2::uuid IS NULL OR (created_at, id) < (
           SELECT created_at, id FROM transfers WHERE user_id = $1 AND id = $2
         ))
         AND strpos(lower(filename), lower($3)) > 0
         AND CASE $4::text
           WHEN 'pending' THEN status IN ('INITIATED','COMPLETING','ABORTING') AND
             (status='ABORTING' OR upload_expires_at > now())
           WHEN 'active' THEN status='COMPLETED' AND expires_at > now()
           WHEN 'attention' THEN (status IN ('INITIATED','COMPLETING') AND upload_expires_at > now())
             OR status='ABORTING' OR (status='REVOKED' AND quota_released_at IS NULL)
           WHEN 'ended' THEN status IN ('EXPIRED','ABORTED','FAILED') OR
             (status='REVOKED' AND quota_released_at IS NOT NULL) OR
             (status='COMPLETED' AND expires_at <= now()) OR
             (status IN ('INITIATED','COMPLETING') AND upload_expires_at <= now())
           ELSE true END
       ORDER BY created_at DESC, id DESC
       LIMIT $5`,
      [userId, cursor ?? null, search.trim(), filter, limit + 1]
    ),
    pool.query(
      `SELECT used_bytes, reserved_bytes, active_uploads
       FROM user_quotas
       WHERE user_id = $1`,
      [userId]
    ),
    pool.query(
      `SELECT bytes_reserved
       FROM user_daily_usage
       WHERE user_id = $1 AND usage_date = (now() AT TIME ZONE 'UTC')::date`,
      [userId]
    ),
  ]);

  const now = Date.now();
  const transfers = transfersRes.rows.slice(0, limit).map((r) => {
    let effectiveStatus = r.status as string;
    if (r.status === 'COMPLETED' && r.expires_at && new Date(r.expires_at).getTime() <= now) {
      effectiveStatus = 'EXPIRED';
    } else if (
      (r.status === 'INITIATED' || r.status === 'COMPLETING') &&
      r.upload_expires_at &&
      new Date(r.upload_expires_at).getTime() <= now
    ) {
      effectiveStatus = 'EXPIRED';
    }
    return {
      id: r.id,
      filename: r.filename,
      sizeBytes: Number(r.declared_size),
      totalParts: r.total_parts,
      status: r.status,
      effectiveStatus,
      expiryHours: r.expiry_hours,
      sha256Hex: r.sha256_hex,
      downloadCount: r.download_count,
      lastRedeemedAt: r.last_redeemed_at,
      createdAt: r.created_at,
      uploadExpiresAt: r.upload_expires_at,
      completedAt: r.completed_at,
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at,
      abortedAt: r.aborted_at,
      storageReclaimed: Boolean(r.object_deleted_at),
      revokeIncomplete: r.status === 'REVOKED' && (!r.object_deleted_at || !r.quota_released_at),
      hasActiveCode: Boolean(r.has_active_code),
    };
  });

  const q = quotaRes.rows[0] ?? { used_bytes: '0', reserved_bytes: '0', active_uploads: 0 };
  const dailyBytes = Number(dailyRes.rows[0]?.bytes_reserved ?? 0);

  return NextResponse.json(
    {
      quotas: {
        usedBytes: Number(q.used_bytes),
        reservedBytes: Number(q.reserved_bytes),
        activeUploads: Number(q.active_uploads),
        dailyUsedBytes: dailyBytes,
        userStorageLimitBytes: USER_STORAGE_LIMIT_BYTES,
        userDailyLimitBytes: USER_DAILY_LIMIT_BYTES,
        concurrentUploadLimit: MAX_CONCURRENT_UPLOADS,
      },
      transfers,
      nextCursor: transfersRes.rows.length > limit ? transfers.at(-1)?.id : null,
    },
    { headers: { 'Cache-Control': 'private, no-store' } }
  );
}
