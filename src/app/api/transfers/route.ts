import { headers } from 'next/headers';
import { NextResponse } from 'next/server';
import { getAuth } from '@/lib/auth';
import { getPool } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const session = await getAuth().api.getSession({
    headers: await headers(),
  });

  if (!session) {
    return NextResponse.json(
      { error: 'UNAUTHORIZED', message: 'Authentication required.' },
      { status: 401 }
    );
  }

  const onlyPending = new URL(request.url).searchParams.get('pending') === '1';
  const pool = getPool();
  const userId = session.user.id;

  const [transfersRes, quotaRes, dailyRes] = await Promise.all([
    pool.query(
      `SELECT
         id, filename, declared_size, total_parts, status,
         expiry_hours, sha256_hex, download_count, last_redeemed_at,
         created_at, upload_expires_at, completed_at, expires_at,
         revoked_at, aborted_at, object_deleted_at, quota_released_at,
         (code_ciphertext IS NOT NULL AND status = 'COMPLETED' AND expires_at > now()) AS has_active_code
       FROM transfers
       WHERE user_id = $1 AND (NOT $2 OR status IN ('INITIATED','COMPLETING','ABORTING'))
       ORDER BY created_at DESC, id DESC
       LIMIT 100`,
      [userId, onlyPending]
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
  const transfers = transfersRes.rows.map((r) => {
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

  return NextResponse.json({
    quotas: {
      usedBytes: Number(q.used_bytes),
      reservedBytes: Number(q.reserved_bytes),
      activeUploads: Number(q.active_uploads),
      dailyUsedBytes: dailyBytes,
      userStorageLimitBytes: 1_500_000_000,
      userDailyLimitBytes: 3_000_000_000,
      concurrentUploadLimit: 2,
    },
    transfers,
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}
