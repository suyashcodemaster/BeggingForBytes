import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  DeleteObjectCommand,
  ListPartsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { makeSignature } from 'better-auth/crypto';
import { Pool } from 'pg';

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnvFile(path.resolve(process.cwd(), '.env.local'));

const PORT = 3210;
const BASE_URL = `http://localhost:${PORT}`;
const MIB = 1024 * 1024;
const PART_SIZE = 8 * MIB;
const md5Hex = (b) => crypto.createHash('md5').update(b).digest('hex');
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
const BUCKET = process.env.R2_BUCKET_NAME;

async function createTestUserAndCookie(label) {
  const userId = `test_${label}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const sessionId = `sess_${crypto.randomUUID().replace(/-/g, '')}`;
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + 3600_000);

  await pool.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified")
     VALUES ($1, $2, $3, true)`,
    [userId, `Test ${label}`, `${userId}@example.test`]
  );
  await pool.query(
    `INSERT INTO "session" ("id", "expiresAt", "token", "userId")
     VALUES ($1, $2, $3, $4)`,
    [sessionId, expiresAt, rawToken, userId]
  );

  const signature = await makeSignature(rawToken, process.env.BETTER_AUTH_SECRET);
  const signedCookieValue = encodeURIComponent(`${rawToken}.${signature}`);
  return { userId, cookie: `better-auth.session_token=${signedCookieValue}` };
}

async function waitForServer(url, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${url}/login`);
      if (r.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Timed out waiting for Next.js test server');
}

async function apiJson(method, pathname, cookie, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE_URL}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, headers: res.headers };
}

async function putPart(url, buffer) {
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: buffer,
  });
  if (res.status !== 200) {
    const text = await res.text();
    throw new Error(`Part PUT failed HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return (res.headers.get('etag') ?? '').replace(/^"|"$/g, '').toLowerCase();
}

const server = spawn('node', ['node_modules/next/dist/bin/next', 'start', '-p', String(PORT)], {
  env: { ...process.env, BETTER_AUTH_URL: BASE_URL, NEXT_PUBLIC_APP_URL: BASE_URL },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const createdUserIds = [];
const createdTransferObjectKeys = [];
const createdOpenUploads = [];

try {
  await waitForServer(BASE_URL);
  console.log('Test server ready on', BASE_URL);

  const userA = await createTestUserAndCookie('A');
  const userB = await createTestUserAndCookie('B');
  createdUserIds.push(userA.userId, userB.userId);

  const gBeforeRes = await pool.query('SELECT used_bytes, reserved_bytes FROM global_quota WHERE id = 1');
  const gBefore = {
    used: Number(gBeforeRes.rows[0].used_bytes),
    reserved: Number(gBeforeRes.rows[0].reserved_bytes),
  };

  // 1. Unauthenticated /start -> 401
  const unauth = await apiJson('POST', '/api/uploads/start', null, {});
  assert.equal(unauth.status, 401, 'Unauthenticated /start must return 401');
  console.log('PASS 1: Unauthenticated POST /api/uploads/start -> 401');

  // 2. Idempotent /start (sequential + parallel)
  const file20 = crypto.randomBytes(20 * MIB); // 3 parts: 8, 8, 4 MiB
  const part1 = file20.subarray(0, PART_SIZE);
  const part2 = file20.subarray(PART_SIZE, 2 * PART_SIZE);
  const part3 = file20.subarray(2 * PART_SIZE);
  const fileHash = sha256Hex(file20);
  const partsPayload = [
    { partNumber: 1, md5Hex: md5Hex(part1) },
    { partNumber: 2, md5Hex: md5Hex(part2) },
    { partNumber: 3, md5Hex: md5Hex(part3) },
  ];

  const idemKey1 = crypto.randomUUID();
  const startBody1 = {
    idempotencyKey: idemKey1,
    filename: 'gate-20mib.bin',
    sizeBytes: file20.length,
    lastModified: 1735560000000,
    partialHash: 'a'.repeat(64),
    expiryHours: 24,
  };
  const [s1, s2] = await Promise.all([
    apiJson('POST', '/api/uploads/start', userA.cookie, startBody1),
    apiJson('POST', '/api/uploads/start', userA.cookie, startBody1),
  ]);
  assert.ok([200, 201].includes(s1.status) && [200, 201].includes(s2.status), 'Both /start must succeed');
  assert.equal(s1.json.transferId, s2.json.transferId, 'Idempotent /start must return same transferId');
  const tid1 = s1.json.transferId;
  const row1 = (await pool.query('SELECT object_key, r2_upload_id, write_id FROM transfers WHERE id = $1', [tid1])).rows[0];
  createdTransferObjectKeys.push(row1.object_key);
  createdOpenUploads.push({ key: row1.object_key, uploadId: row1.r2_upload_id });

  const qAfter1 = (await pool.query('SELECT used_bytes, reserved_bytes, active_uploads FROM user_quotas WHERE user_id = $1', [userA.userId])).rows[0];
  assert.equal(Number(qAfter1.reserved_bytes), file20.length, 'Quota reserved once');
  assert.equal(Number(qAfter1.active_uploads), 1, 'active_uploads must be 1');
  console.log('PASS 2: Parallel idempotent /start -> same transferId, reserved once:', {
    statuses: [s1.status, s2.status],
    reservedBytes: Number(qAfter1.reserved_bytes),
    activeUploads: Number(qAfter1.active_uploads),
  });

  // 3. Fix 7: /start replay without r2_upload_id -> creates one, saves only if still empty, aborts extra
  const oldUploadId = row1.r2_upload_id;
  await pool.query('UPDATE transfers SET r2_upload_id = NULL WHERE id = $1', [tid1]);
  const [rep1, rep2] = await Promise.all([
    apiJson('POST', '/api/uploads/start', userA.cookie, startBody1),
    apiJson('POST', '/api/uploads/start', userA.cookie, startBody1),
  ]);
  assert.equal(rep1.status, 200);
  assert.equal(rep2.status, 200);
  assert.equal(rep1.json.transferId, tid1);
  const winningUploadId = (await pool.query('SELECT r2_upload_id FROM transfers WHERE id = $1', [tid1])).rows[0].r2_upload_id;
  assert.ok(winningUploadId && winningUploadId !== oldUploadId, 'Must persist new r2_upload_id');
  await s3.send(new ListPartsCommand({ Bucket: BUCKET, Key: row1.object_key, UploadId: winningUploadId }));
  await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: row1.object_key, UploadId: oldUploadId })).catch(() => {});
  createdOpenUploads[0].uploadId = winningUploadId;
  console.log('PASS 3 (Fix 7): Concurrent /start replay without r2_upload_id -> single winning uploadId saved & verified');

  // 4. Concurrent upload limit (userA already has 1 active upload; fire 2 more -> 1 succeeds, 1 gets 429)
  const makeStart = (name) =>
    apiJson('POST', '/api/uploads/start', userA.cookie, {
      idempotencyKey: crypto.randomUUID(),
      filename: name,
      sizeBytes: 8 * MIB,
      lastModified: 1735560000000,
      partialHash: 'b'.repeat(64),
      expiryHours: 1,
    });
  const [c1, c2] = await Promise.all([makeStart('c1.bin'), makeStart('c2.bin')]);
  const cStatuses = [c1.status, c2.status].sort();
  assert.deepEqual(cStatuses, [201, 429], `Expected [201, 429], got ${cStatuses}`);
  const winner = c1.status === 201 ? c1 : c2;
  const loser = c1.status === 429 ? c1 : c2;
  assert.equal(loser.json.error, 'CONCURRENT_UPLOAD_LIMIT');
  const tid2 = winner.json.transferId;
  const row2 = (await pool.query('SELECT object_key, r2_upload_id FROM transfers WHERE id = $1', [tid2])).rows[0];
  createdOpenUploads.push({ key: row2.object_key, uploadId: row2.r2_upload_id });
  console.log('PASS 4: Concurrent limit enforced (max 2 active uploads):', { statuses: cStatuses, rejectedCode: loser.json.error });

  // 5. Fix 6: Sign max 3 URLs, 15-min expiry, cap total_parts * 10 + 50 (= 80 for 3 parts)
  const sign4 = await apiJson('POST', `/api/uploads/${tid1}/parts/sign`, userA.cookie, {
    partNumbers: [1, 2, 3, 1],
  });
  assert.equal(sign4.status, 400);
  const sign3 = await apiJson('POST', `/api/uploads/${tid1}/parts/sign`, userA.cookie, {
    partNumbers: [1, 2, 3],
  });
  assert.equal(sign3.status, 200);
  assert.equal(sign3.json.urls.length, 3);
  const signedUrlObj = new URL(sign3.json.urls[0].url);
  assert.equal(signedUrlObj.searchParams.get('X-Amz-Expires'), '900', 'Expected 15-min (900s) expiry');
  assert.ok((signedUrlObj.searchParams.get('X-Amz-SignedHeaders') ?? '').includes('content-length'));

  // Test cap boundary (3 * 10 + 50 = 80)
  await pool.query('UPDATE transfers SET presign_calls_count = 79 WHERE id = $1', [tid1]);
  const signOver = await apiJson('POST', `/api/uploads/${tid1}/parts/sign`, userA.cookie, {
    partNumbers: [1, 2],
  });
  assert.equal(signOver.status, 429);
  assert.equal(signOver.json.error, 'PRESIGN_LIMIT_EXCEEDED');
  const signExactCap = await apiJson('POST', `/api/uploads/${tid1}/parts/sign`, userA.cookie, {
    partNumbers: [1],
  });
  assert.equal(signExactCap.status, 200);
  console.log('PASS 5 (Fix 6): Sign batch max 3, 900s expiry, cap total_parts*10+50 enforced');

  // 6. Upload 20 MiB directly to R2 using the 3 signed URLs
  const [etag1, etag2, etag3] = await Promise.all([
    putPart(sign3.json.urls[0].url, part1),
    putPart(sign3.json.urls[1].url, part2),
    putPart(sign3.json.urls[2].url, part3),
  ]);
  assert.equal(etag1, partsPayload[0].md5Hex);
  assert.equal(etag2, partsPayload[1].md5Hex);
  assert.equal(etag3, partsPayload[2].md5Hex);
  console.log('PASS 6: Uploaded 20 MiB (3 parts) directly to R2; ETags match MD5');

  // 7. Fix 5: Tampered MD5 in /complete -> 422 INTEGRITY_CHECK_FAILED with badParts, upload NOT aborted!
  const badComplete = await apiJson('POST', `/api/uploads/${tid1}/complete`, userA.cookie, {
    sha256Hex: fileHash,
    parts: [
      partsPayload[0],
      { partNumber: 2, md5Hex: '0'.repeat(32) },
      partsPayload[2],
    ],
  });
  assert.equal(badComplete.status, 422);
  assert.equal(badComplete.json.error, 'INTEGRITY_CHECK_FAILED');
  assert.equal(badComplete.json.details.badParts[0].partNumber, 2);
  assert.equal(badComplete.json.details.badParts[0].reason, 'ETAG_MISMATCH');

  const partsAfterBad = await apiJson('GET', `/api/uploads/${tid1}/parts`, userA.cookie);
  assert.equal(partsAfterBad.status, 200);
  assert.equal(partsAfterBad.json.status, 'INITIATED');
  assert.equal(partsAfterBad.json.uploadedParts.length, 3, 'All 3 parts must still exist (not aborted)');
  console.log('PASS 7 (Fix 5): Bad part returned 422 naming part 2 and kept R2 upload intact');

  // 8. Fix 4: COMPLETING row must still be readable via GET /api/uploads/[id]/parts
  await pool.query("UPDATE transfers SET status = 'COMPLETING' WHERE id = $1", [tid1]);
  const partsCompleting = await apiJson('GET', `/api/uploads/${tid1}/parts`, userA.cookie);
  assert.equal(partsCompleting.status, 200);
  assert.equal(partsCompleting.json.status, 'COMPLETING');
  assert.equal(partsCompleting.json.uploadedParts.length, 3);
  console.log('PASS 8 (Fix 4): GET /parts includes COMPLETING rows');

  // 9. Fix 2: Complete directly at R2 (simulating HTTP timeout after R2 committed), then retry /complete
  await s3.send(
    new CompleteMultipartUploadCommand({
      Bucket: BUCKET,
      Key: row1.object_key,
      UploadId: winningUploadId,
      IfNoneMatch: '*',
      MultipartUpload: {
        Parts: partsPayload.map((p) => ({ PartNumber: p.partNumber, ETag: `"${p.md5Hex}"` })),
      },
    })
  );
  // Now DB is still COMPLETING with r2_upload_id pointing to a completed upload (ListParts => NoSuchUpload!)
  // Fire 3 concurrent /complete calls to ALSO test Fix 3 simultaneously!
  const [fin1, fin2, fin3] = await Promise.all([
    apiJson('POST', `/api/uploads/${tid1}/complete`, userA.cookie, { sha256Hex: fileHash, parts: partsPayload }),
    apiJson('POST', `/api/uploads/${tid1}/complete`, userA.cookie, { sha256Hex: fileHash, parts: partsPayload }),
    apiJson('POST', `/api/uploads/${tid1}/complete`, userA.cookie, { sha256Hex: fileHash, parts: partsPayload }),
  ]);
  assert.equal(fin1.status, 200);
  assert.equal(fin2.status, 200);
  assert.equal(fin3.status, 200);
  assert.ok(fin1.json.code && /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/.test(fin1.json.code));
  assert.equal(fin1.json.code, fin2.json.code, 'Concurrent /complete must return identical code');
  assert.equal(fin1.json.code, fin3.json.code, 'Concurrent /complete must return identical code');

  const qAfterComplete = (
    await pool.query('SELECT used_bytes, reserved_bytes, active_uploads FROM user_quotas WHERE user_id = $1', [userA.userId])
  ).rows[0];
  assert.equal(Number(qAfterComplete.used_bytes), file20.length, 'used_bytes moved exactly once');
  assert.equal(Number(qAfterComplete.reserved_bytes), 8 * MIB, 'only tid2 remains reserved');
  assert.equal(Number(qAfterComplete.active_uploads), 1, 'only tid2 remains active');
  console.log('PASS 9 (Fix 2 + Fix 3): NoSuchUpload reconciled via HeadObject & 3 concurrent /complete returned same code, quota moved once:', {
    code: fin1.json.code,
    usedBytes: Number(qAfterComplete.used_bytes),
    reservedBytes: Number(qAfterComplete.reserved_bytes),
    activeUploads: Number(qAfterComplete.active_uploads),
  });

  // 10. Cross-user unauthorized access (User B -> User A's transfers) -> 404 everywhere
  const crossChecks = [
    ['GET', `/api/uploads/${tid2}/parts`],
    ['POST', `/api/uploads/${tid2}/parts/sign`, { partNumbers: [1] }],
    ['POST', `/api/uploads/${tid2}/complete`, {}],
    ['POST', `/api/uploads/${tid2}/abort`],
    ['GET', `/api/uploads/${tid1}/parts`],
  ];
  for (const [method, p, body] of crossChecks) {
    const r = await apiJson(method, p, userB.cookie, body);
    assert.equal(r.status, 404, `Cross-user ${method} ${p} expected 404, got ${r.status}`);
  }
  console.log('PASS 10: Cross-user access returned 404 on all upload endpoints');

  // 11. Abort tid2 -> R2 aborted & reserved_bytes released, daily usage NOT refunded
  const abortRes = await apiJson('POST', `/api/uploads/${tid2}/abort`, userA.cookie);
  assert.equal(abortRes.status, 200);
  assert.equal(abortRes.json.status, 'ABORTED');
  const abortReplay = await apiJson('POST', `/api/uploads/${tid2}/abort`, userA.cookie);
  assert.equal(abortReplay.status, 200);

  const qAfterAbort = (
    await pool.query('SELECT used_bytes, reserved_bytes, active_uploads FROM user_quotas WHERE user_id = $1', [userA.userId])
  ).rows[0];
  const dailyAfterAbort = (
    await pool.query(
      `SELECT bytes_reserved FROM user_daily_usage WHERE user_id = $1 AND usage_date = (now() AT TIME ZONE 'UTC')::date`,
      [userA.userId]
    )
  ).rows[0];
  assert.equal(Number(qAfterAbort.reserved_bytes), 0);
  assert.equal(Number(qAfterAbort.active_uploads), 0);
  assert.equal(Number(dailyAfterAbort.bytes_reserved), file20.length + 8 * MIB, 'Daily budget must not refund on abort');
  console.log('PASS 11: Abort released reserved_bytes & active_uploads while keeping daily usage non-refunded');

  // 12. Fix 8: Opportunistic cleanup invoked via /start reclaims expired INITIATED, COMPLETING, ABORTING rows idempotently
  const expStart1 = await apiJson('POST', '/api/uploads/start', userB.cookie, {
    idempotencyKey: crypto.randomUUID(),
    filename: 'expired-completing.bin',
    sizeBytes: 8 * MIB,
    lastModified: 1735560000000,
    partialHash: 'c'.repeat(64),
    expiryHours: 1,
  });
  const expStart2 = await apiJson('POST', '/api/uploads/start', userB.cookie, {
    idempotencyKey: crypto.randomUUID(),
    filename: 'expired-aborting.bin',
    sizeBytes: 8 * MIB,
    lastModified: 1735560000000,
    partialHash: 'd'.repeat(64),
    expiryHours: 1,
  });
  assert.equal(expStart1.status, 201);
  assert.equal(expStart2.status, 201);
  await pool.query(
    `UPDATE transfers SET status = 'COMPLETING', upload_expires_at = now() - interval '5 minutes' WHERE id = $1`,
    [expStart1.json.transferId]
  );
  await pool.query(
    `UPDATE transfers SET status = 'ABORTING', upload_expires_at = now() - interval '5 minutes' WHERE id = $1`,
    [expStart2.json.transferId]
  );

  // Trigger concurrent opportunistic cleanup via two simultaneous /start calls from User B
  const [cleanTrig1, cleanTrig2] = await Promise.all([
    apiJson('POST', '/api/uploads/start', userB.cookie, {
      idempotencyKey: crypto.randomUUID(),
      filename: 'fresh-after-clean-1.bin',
      sizeBytes: 4 * MIB,
      lastModified: 1735560000000,
      partialHash: 'e'.repeat(64),
      expiryHours: 1,
    }),
    apiJson('POST', '/api/uploads/start', userB.cookie, {
      idempotencyKey: crypto.randomUUID(),
      filename: 'fresh-after-clean-2.bin',
      sizeBytes: 4 * MIB,
      lastModified: 1735560000000,
      partialHash: 'f'.repeat(64),
      expiryHours: 1,
    }),
  ]);
  assert.ok(cleanTrig1.status === 201 && cleanTrig2.status === 201, `Expected both 201 after cleanup, got ${cleanTrig1.status}, ${cleanTrig2.status}`);
  for (const ct of [cleanTrig1, cleanTrig2]) {
    await apiJson('POST', `/api/uploads/${ct.json.transferId}/abort`, userB.cookie);
  }
  const bRows = (
    await pool.query('SELECT status, quota_released_at FROM transfers WHERE id = ANY($1::uuid[]) ORDER BY filename', [
      [expStart1.json.transferId, expStart2.json.transferId],
    ])
  ).rows;
  const bQuota = (
    await pool.query('SELECT used_bytes, reserved_bytes, active_uploads FROM user_quotas WHERE user_id = $1', [userB.userId])
  ).rows[0];
  assert.equal(Number(bQuota.reserved_bytes), 0);
  assert.equal(Number(bQuota.active_uploads), 0);
  assert.ok(bRows.every((r) => r.quota_released_at !== null));
  console.log('PASS 12 (Fix 4 + Fix 8): Concurrent opportunistic cleanup reclaimed expired COMPLETING & ABORTING rows once:', {
    statuses: bRows.map((r) => r.status),
    userBReserved: Number(bQuota.reserved_bytes),
    userBActive: Number(bQuota.active_uploads),
  });

  // Reset global_quota adjustment check happens after cleanup in finally
  console.log('\n=== PHASE 2 INTEGRATION SUITE: ALL 12 CHECKS PASSED ===');

  // Verify global_quota reflects exact remaining tid1 used bytes (before teardown)
  const gEnd = await pool.query('SELECT used_bytes, reserved_bytes FROM global_quota WHERE id = 1');
  assert.equal(Number(gEnd.rows[0].used_bytes), gBefore.used + file20.length);
  assert.equal(Number(gEnd.rows[0].reserved_bytes), gBefore.reserved);
  console.log('Global quota invariant verified:', {
    usedDelta: Number(gEnd.rows[0].used_bytes) - gBefore.used,
    reservedDelta: Number(gEnd.rows[0].reserved_bytes) - gBefore.reserved,
  });
} finally {
  server.kill('SIGTERM');

  // Clean up R2 test objects and open multipart uploads
  for (const key of createdTransferObjectKeys) {
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key })).catch(() => {});
  }
  for (const up of createdOpenUploads) {
    if (up.uploadId) {
      await s3
        .send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: up.key, UploadId: up.uploadId }))
        .catch(() => {});
    }
  }

  // Delete test users (cascades to sessions, quotas, daily usage, transfers) and adjust global_quota
  if (createdUserIds.length > 0) {
    const sums = await pool.query(
      `SELECT COALESCE(SUM(used_bytes), 0) AS u, COALESCE(SUM(reserved_bytes), 0) AS r
       FROM user_quotas WHERE user_id = ANY($1::text[])`,
      [createdUserIds]
    );
    const remU = Number(sums.rows[0].u);
    const remR = Number(sums.rows[0].r);
    await pool.query(`DELETE FROM "user" WHERE id = ANY($1::text[])`, [createdUserIds]);
    if (remU > 0 || remR > 0) {
      await pool.query(
        `UPDATE global_quota
         SET used_bytes = GREATEST(0, used_bytes - $1),
             reserved_bytes = GREATEST(0, reserved_bytes - $2),
             updated_at = now()
         WHERE id = 1`,
        [remU, remR]
      );
    }
  }
  await pool.end();
}
