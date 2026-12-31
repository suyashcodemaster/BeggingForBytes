import { getPool } from './db';
import { abortR2MultipartUpload, createR2MultipartUpload } from './r2';

interface MultipartSession {
  id: string;
  filename: string;
  object_key: string;
  write_id: string;
  r2_upload_id: string | null;
}

export async function initializeUpload(row: MultipartSession) {
  if (row.r2_upload_id) return row.r2_upload_id;
  const uploadId = await createR2MultipartUpload({
    objectKey: row.object_key,
    filename: row.filename,
    writeId: row.write_id,
  });
  // A slow create can lose to a second request, cancellation or expiry.
  // If the database connection fails, re-read before deciding which ID to abort.
  const pool = getPool();
  const saved = await pool
    .query(
      `UPDATE transfers SET r2_upload_id = $1
     WHERE id = $2 AND r2_upload_id IS NULL AND status = 'INITIATED'
       AND quota_released_at IS NULL AND upload_expires_at > now()`,
      [uploadId, row.id]
    )
    .catch(() => null);
  if (saved?.rowCount) return uploadId;
  const {
    rows: [current],
  } = await pool.query(
    `SELECT r2_upload_id FROM transfers WHERE id = $1 AND status IN ('INITIATED','COMPLETING')
       AND quota_released_at IS NULL AND upload_expires_at > now()`,
    [row.id]
  );
  if (current?.r2_upload_id !== uploadId) {
    await abortR2MultipartUpload(row.object_key, uploadId);
  }
  if (!current?.r2_upload_id) throw new Error('Upload no longer available');
  return current.r2_upload_id as string;
}
