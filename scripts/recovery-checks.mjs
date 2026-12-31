import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { CompleteMultipartUploadCommand, HeadObjectCommand } from '@aws-sdk/client-s3';

export async function recoveryChecks({ apiJson, pool, s3, user, putPart }) {
  const bytes = Buffer.from('fixture');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const input = {
    idempotencyKey: randomUUID(),
    filename: 'fixture.bin',
    sizeBytes: bytes.length,
    lastModified: 0,
    partialHash: hash,
    expiryHours: 1,
  };
  const post = (path, body) => apiJson('POST', '/api/uploads/' + path, user.cookieHeader, body);
  assert.equal(
    (
      await apiJson('POST', '/api/uploads/start', user.cookieHeader, input, {
        Origin: 'https://unrelated.invalid',
      })
    ).status,
    403
  );
  assert.equal((await post('start', { ...input, oversized: 'a'.repeat(17000) })).status, 400);
  const {
    json: { transferId: id },
  } = await post('start', input);
  assert.ok(id);
  const conflict = await post('start', { ...input, sizeBytes: 42 });
  const {
    json: { urls },
  } = await post(id + '/parts/sign', { partNumbers: [1] });
  const md5 = await putPart(urls[0].url, bytes);
  const {
    rows: [row],
  } = await pool.query(
    "UPDATE transfers SET status = 'COMPLETING' WHERE id = $1 RETURNING object_key, r2_upload_id",
    [id]
  );
  const target = { Bucket: process.env.R2_BUCKET_NAME, Key: row.object_key };
  await s3.send(
    new CompleteMultipartUploadCommand({
      ...target,
      UploadId: row.r2_upload_id,
      MultipartUpload: { Parts: [{ PartNumber: 1, ETag: '"' + md5 + '"' }] },
    })
  );
  // Simulate the process exiting after R2 committed and before the final SQL transaction.
  const complete = () => post(id + '/complete', { sha256Hex: hash, parts: [{ partNumber: 1, md5Hex: md5 }] });
  const original = (await pool.query('SELECT write_id FROM transfers WHERE id=$1', [id])).rows[0].write_id;
  await pool.query('UPDATE transfers SET write_id=$1 WHERE id=$2', [randomUUID(), id]);
  assert.equal((await complete()).status, 422);
  await pool.query('UPDATE transfers SET write_id=$1 WHERE id=$2', [original, id]);
  await pool.query('UPDATE transfers SET declared_size=declared_size+1 WHERE id=$1', [id]);
  assert.equal((await complete()).status, 422);
  await pool.query('UPDATE transfers SET declared_size=declared_size-1 WHERE id=$1', [id]);
  assert.equal(
    (await post(id + '/complete', { sha256Hex: hash, parts: [{ partNumber: 1, md5Hex: '0'.repeat(32) }] }))
      .status,
    422
  );
  console.log('PASS crash reconciliation rejects wrong write ID, size and composite ETag');
  const invalid = await post(id + '/complete', {});
  assert.equal(invalid.status, 400);
  const state = (await pool.query('SELECT status FROM transfers WHERE id = $1', [id])).rows[0].status;
  const aborted = await Promise.all([post(id + '/abort'), post(id + '/abort')]);
  const objectExists = await s3.send(new HeadObjectCommand(target)).then(
    () => true,
    (err) => {
      if (err.$metadata?.httpStatusCode === 404) return false;
      throw err;
    }
  );
  const counts = (
    await pool.query('SELECT reserved_bytes,active_uploads FROM user_quotas WHERE user_id=$1', [user.userId])
  ).rows[0];
  const remaining = 600000 - (Date.now() % 600000);
  if (remaining < 15000) await new Promise((resolve) => setTimeout(resolve, remaining + 100));
  const invalidCodes = await Promise.all(
    Array.from({ length: 16 }, () => apiJson('POST', '/api/shares/redeem', null, { code: 'invalid' }))
  );
  const observation = {
    conflict: conflict.status,
    state,
    objectExists,
    abort: aborted.map((r) => r.status),
    ...counts,
    rejected: invalidCodes.filter((r) => r.status === 429).length,
  };
  console.log('Crash, conflicting replay and parallel limiter', observation);
  assert.deepEqual(observation, {
    conflict: 409,
    state: 'COMPLETING',
    objectExists: false,
    abort: [200, 200],
    reserved_bytes: '0',
    active_uploads: 0,
    rejected: 6,
  });
  for (const sizeBytes of [0, -1, 524288001, 1.5]) {
    assert.equal((await post('start', { ...input, idempotencyKey: randomUUID(), sizeBytes })).status, 400);
  }
  for (const [table, column, value, expected] of [
    ['global_quota', 'used_bytes', 8000000000, 'GLOBAL_QUOTA_EXCEEDED'],
    ['user_quotas', 'used_bytes', 1500000000, 'USER_STORAGE_QUOTA_EXCEEDED'],
    ['user_daily_usage', 'bytes_reserved', 3000000000, 'DAILY_QUOTA_EXCEEDED'],
  ]) {
    const filter = table === 'global_quota' ? 'id=1' : 'user_id=$1';
    const args = table === 'global_quota' ? [] : [user.userId];
    const original = (await pool.query(`SELECT ${column} AS value FROM ${table} WHERE ${filter}`, args))
      .rows[0].value;
    const update = (v) =>
      pool.query(`UPDATE ${table} SET ${column}=$${args.length + 1} WHERE ${filter}`, [...args, v]);
    await update(value);
    try {
      assert.equal((await post('start', { ...input, idempotencyKey: randomUUID() })).json.error, expected);
    } finally {
      await update(original);
    }
  }
  console.log('PASS size, storage and daily quota boundaries');
}
