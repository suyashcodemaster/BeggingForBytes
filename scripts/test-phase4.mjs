import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { makeSignature } from 'better-auth/crypto';
import { Pool } from 'pg';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');

const REPO_ROOT = process.cwd();
for (const rawLine of fs.readFileSync(path.join(REPO_ROOT, '.env.local'), 'utf8').split(/\r?\n/)) {
  const line = rawLine.trim();
  if (!line || line.startsWith('#')) continue;
  const eq = line.indexOf('=');
  if (eq === -1) continue;
  const k = line.slice(0, eq).trim();
  const v = line.slice(eq + 1).trim();
  if (!process.env[k]) process.env[k] = v;
}

const PORT = 3220;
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

async function waitForServer(url, timeoutMs = 25_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${url}/s`);
      if (r.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Timed out waiting for Next.js server');
}

async function createTestUser(label) {
  const userId = `test_p4_${label}_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const sessionId = `sess_${crypto.randomUUID().replace(/-/g, '')}`;
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + 3600_000);
  await pool.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified") VALUES ($1, $2, $3, true)`,
    [userId, `Test P4 ${label}`, `${userId}@example.test`]
  );
  await pool.query(
    `INSERT INTO "session" ("id", "expiresAt", "token", "userId") VALUES ($1, $2, $3, $4)`,
    [sessionId, expiresAt, rawToken, userId]
  );
  const sig = await makeSignature(rawToken, process.env.BETTER_AUTH_SECRET);
  const cookieValue = encodeURIComponent(`${rawToken}.${sig}`);
  return { userId, cookieValue, cookieHeader: `better-auth.session_token=${cookieValue}` };
}

async function apiJson(method, pathname, cookie, body, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE_URL}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON
  }
  return { status: res.status, text, json, headers: res.headers };
}

const server = spawn('node', [path.join(REPO_ROOT, 'node_modules/next/dist/bin/next'), 'start', '-p', String(PORT)], {
  cwd: REPO_ROOT,
  env: { ...process.env, BETTER_AUTH_URL: BASE_URL, NEXT_PUBLIC_APP_URL: BASE_URL },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let browser;
const createdUserIds = [];
const createdKeys = [];
const openUploads = [];

try {
  await waitForServer(BASE_URL);
  console.log('Test server ready on', BASE_URL);

  const userA = await createTestUser('A');
  const userB = await createTestUser('B');
  createdUserIds.push(userA.userId, userB.userId);

  // 1. Unauthenticated cron & transfer endpoints -> 401
  assert.equal((await apiJson('GET', '/api/internal/cleanup', null)).status, 401);
  assert.equal(
    (await apiJson('GET', '/api/internal/cleanup', null, undefined, { Authorization: 'Bearer wrong' })).status,
    401
  );
  assert.equal((await apiJson('GET', '/api/transfers/00000000-0000-0000-0000-000000000000/code', null)).status, 401);
  assert.equal((await apiJson('POST', '/api/transfers/00000000-0000-0000-0000-000000000000/revoke', null)).status, 401);
  console.log('PASS 1: Unauthenticated cleanup/code/revoke -> 401');

  // 2. Upload & complete a real 12 MiB file for User A
  const file12 = crypto.randomBytes(12 * MIB);
  const p1 = file12.subarray(0, PART_SIZE);
  const p2 = file12.subarray(PART_SIZE);
  const sha = sha256Hex(file12);

  const startRes = await apiJson('POST', '/api/uploads/start', userA.cookieHeader, {
    idempotencyKey: crypto.randomUUID(),
    filename: 'dispatch-12m.bin',
    sizeBytes: file12.length,
    lastModified: 1735560000000,
    partialHash: 'a'.repeat(64),
    expiryHours: 24,
  });
  assert.equal(startRes.status, 201);
  const tid = startRes.json.transferId;
  const dbRow = (await pool.query('SELECT object_key, r2_upload_id FROM transfers WHERE id = $1', [tid])).rows[0];
  createdKeys.push(dbRow.object_key);
  openUploads.push({ key: dbRow.object_key, uploadId: dbRow.r2_upload_id });

  const signRes = await apiJson('POST', `/api/uploads/${tid}/parts/sign`, userA.cookieHeader, {
    partNumbers: [1, 2],
  });
  assert.equal(signRes.status, 200);
  for (const [idx, buf] of [
    [0, p1],
    [1, p2],
  ]) {
    const up = await fetch(signRes.json.urls[idx].url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buf,
    });
    assert.equal(up.status, 200);
  }
  const compRes = await apiJson('POST', `/api/uploads/${tid}/complete`, userA.cookieHeader, {
    sha256Hex: sha,
    parts: [
      { partNumber: 1, md5Hex: md5Hex(p1) },
      { partNumber: 2, md5Hex: md5Hex(p2) },
    ],
  });
  assert.equal(compRes.status, 200);
  const code = compRes.json.code;
  console.log('PASS 2: Uploaded & completed real 12 MiB share:', { transferId: tid, code });

  // 3. Cross-user 404 checks
  assert.equal((await apiJson('GET', `/api/transfers/${tid}/code`, userB.cookieHeader)).status, 404);
  assert.equal((await apiJson('POST', `/api/transfers/${tid}/revoke`, userB.cookieHeader)).status, 404);
  const bList = await apiJson('GET', '/api/transfers', userB.cookieHeader);
  assert.equal(bList.status, 200);
  assert.equal(bList.json.transfers.length, 0);
  console.log('PASS 3: Cross-user code/revoke -> 404 and dashboard list isolated');

  // 4. Owner re-copy code endpoint
  const ownerCode = await apiJson('GET', `/api/transfers/${tid}/code`, userA.cookieHeader);
  assert.equal(ownerCode.status, 200);
  assert.equal(ownerCode.json.code, code);
  console.log('PASS 4: Owner GET /api/transfers/[id]/code decrypted matching code');

  // 5. Incognito browser /s#CODE redemption + Range download + SHA-256 + Fallback 2 headers check
  browser = await chromium.launch({
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless: true,
  });
  const anonCtx = await browser.newContext();
  const anonPage = await anonCtx.newPage();
  const redeemUrls = [];
  anonPage.on('response', async (res) => {
    if (res.url().includes('/api/shares/redeem') && res.status() === 200) {
      redeemUrls.push((await res.json()).downloadUrl);
    }
  });
  await anonPage.goto(`${BASE_URL}/s#${code.toLowerCase()}`, { waitUntil: 'networkidle' });
  const prefilled = await anonPage.locator('#redeem-code-input').inputValue();
  assert.equal(prefilled, code, 'Input must auto-fill from URL #fragment');
  await anonPage.getByRole('button', { name: 'Retrieve' }).click();
  await anonPage.waitForSelector('text=Ready to download', { timeout: 10_000 });
  const redeemText = await anonPage.locator('body').innerText();
  assert.ok(redeemText.includes(sha), 'SHA-256 must display on /s');
  assert.ok(redeemText.includes('dispatch-12m.bin'));
  const dlUrl = redeemUrls[0];
  assert.ok(dlUrl && dlUrl.includes('r2.cloudflarestorage.com'), 'Expected direct presigned R2 GET URL');

  // Verify Range 206 + immutable headers + missing nosniff (documented Fallback 2 limit)
  const r1 = await fetch(dlUrl, { headers: { Range: 'bytes=0-1048575' } });
  const b1 = Buffer.from(await r1.arrayBuffer());
  assert.equal(r1.status, 206);
  assert.equal(b1.length, 1048576);
  assert.ok((r1.headers.get('content-disposition') ?? '').startsWith('attachment;'));
  assert.equal(r1.headers.get('content-type'), 'application/octet-stream');
  assert.equal(r1.headers.get('cache-control'), 'private, no-store');
  assert.equal(r1.headers.get('x-content-type-options'), null);

  // Full download SHA-256 check
  const fullRes = await fetch(dlUrl);
  const fullBuf = Buffer.from(await fullRes.arrayBuffer());
  assert.equal(fullRes.status, 200);
  assert.equal(sha256Hex(fullBuf), sha);

  // Confirm download_count stayed 1 (not incremented by Range/GET requests)
  const cntAfter = (await pool.query('SELECT download_count FROM transfers WHERE id = $1', [tid])).rows[0].download_count;
  assert.equal(Number(cntAfter), 1);
  await anonCtx.close();
  console.log('PASS 5: Incognito /s#CODE redeemed, Range 206 + full SHA-256 verified, nosniff absent (Fallback 2), download_count=1');

  // 6. Dashboard UI + simulated REVOKE_INCOMPLETE + Retry revoke + confirm real revoke
  const dashCtx = await browser.newContext();
  await dashCtx.addCookies([
    {
      name: 'better-auth.session_token',
      value: userA.cookieValue,
      domain: 'localhost',
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const dashPage = await dashCtx.newPage();
  let revokeCalls = 0;
  await dashPage.route(`**/api/transfers/${tid}/revoke`, async (route) => {
    revokeCalls += 1;
    if (revokeCalls === 1) {
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'REVOKE_INCOMPLETE',
          message: 'Access code was revoked, but storage deletion could not be confirmed yet.',
          details: { transferId: tid, status: 'REVOKED', storageReclaimed: false, revokeIncomplete: true },
        }),
      });
    } else {
      await route.continue();
    }
  });

  await dashPage.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle' });
  await dashPage.waitForSelector('text=dispatch-12m.bin', { timeout: 10_000 });
  await dashPage.locator('button:visible', { hasText: 'Revoke' }).first().click();
  await dashPage.waitForSelector('text=REVOKE INCOMPLETE', { timeout: 10_000 });
  await dashPage.waitForSelector('text=Retry revoke', { timeout: 10_000 });
  console.log('PASS 6a: Dashboard displayed REVOKE INCOMPLETE + Retry revoke on 502');

  await dashPage.locator('button:visible', { hasText: 'Retry revoke' }).first().click();
  await dashPage.waitForSelector('text=REVOKED', { timeout: 10_000 });
  await dashPage.unroute(`**/api/transfers/${tid}/revoke`);
  await dashCtx.close();

  // Confirm DB wiped ciphertext, object deleted, quota released
  const revokedRow = (
    await pool.query(
      'SELECT status, code_ciphertext, code_iv, code_auth_tag, object_deleted_at, quota_released_at FROM transfers WHERE id = $1',
      [tid]
    )
  ).rows[0];
  assert.equal(revokedRow.status, 'REVOKED');
  assert.equal(revokedRow.code_ciphertext, null);
  assert.equal(revokedRow.code_iv, null);
  assert.equal(revokedRow.code_auth_tag, null);
  assert.ok(revokedRow.object_deleted_at !== null);
  assert.ok(revokedRow.quota_released_at !== null);

  const uqAfterRevoke = (await pool.query('SELECT used_bytes, reserved_bytes FROM user_quotas WHERE user_id = $1', [userA.userId])).rows[0];
  assert.equal(Number(uqAfterRevoke.used_bytes), 0);

  // Post-revoke: previously issued presigned GET URL must return 404!
  const dlAfterRevoke = await fetch(dlUrl);
  assert.equal(dlAfterRevoke.status, 404, `Expected 404 on revoked presigned GET, got ${dlAfterRevoke.status}`);

  // Post-revoke: /api/transfers/[id]/code -> 410
  assert.equal((await apiJson('GET', `/api/transfers/${tid}/code`, userA.cookieHeader)).status, 410);

  // Post-revoke: identical 404 response for revoked code vs bogus code!
  const revRedeem = await apiJson('POST', '/api/shares/redeem', null, { code }, { 'x-real-ip': '198.51.100.10' });
  const bogRedeem = await apiJson('POST', '/api/shares/redeem', null, { code: '00000-00000' }, { 'x-real-ip': '198.51.100.11' });
  assert.equal(revRedeem.status, 404);
  assert.equal(bogRedeem.status, 404);
  assert.equal(revRedeem.text, bogRedeem.text, 'Revoked and bogus codes must return byte-identical 404 JSON');
  console.log('PASS 6b: Retry revoke deleted R2 object (old GET -> 404), wiped ciphertext, released quota, uniform 404');

  // 7. Fix 9: Atomic rate limit check (10 fails -> 404, attempts 11-12 -> 429)
  const rlIp = '203.0.113.77';
  const rlStatuses = [];
  for (let i = 1; i <= 12; i++) {
    const r = await apiJson('POST', '/api/shares/redeem', null, { code: '99999-99999' }, { 'x-real-ip': rlIp });
    rlStatuses.push(r.status);
    if (i >= 11) {
      assert.equal(r.json.error, 'RATE_LIMITED');
      assert.ok(r.headers.get('retry-after'), 'Expected Retry-After header on 429');
    }
  }
  assert.deepEqual(rlStatuses, [404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 429, 429]);
  console.log('PASS 7 (Fix 9): Atomic rate limit statuses:', rlStatuses);

  // 8. Daily cron GET /api/internal/cleanup (expired COMPLETED + expired COMPLETING + expired ABORTING, idempotent)
  const expObjKey = `transfers/${userB.userId}/${crypto.randomUUID()}`;
  createdKeys.push(expObjKey);
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: expObjKey, Body: Buffer.alloc(1024, 7) }));

  const expCompId = crypto.randomUUID();
  const expIncompId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO user_quotas (user_id, used_bytes, reserved_bytes, active_uploads)
     VALUES ($1, 1024, 2048, 1)
     ON CONFLICT (user_id) DO UPDATE SET used_bytes = 1024, reserved_bytes = 2048, active_uploads = 1`,
    [userB.userId]
  );
  await pool.query(
    `UPDATE global_quota SET used_bytes = used_bytes + 1024, reserved_bytes = reserved_bytes + 2048 WHERE id = 1`
  );
  await pool.query(
    `INSERT INTO transfers (
       id, user_id, idempotency_key, status, filename, declared_size, total_parts,
       file_last_modified, partial_hash, object_key, expiry_hours, code_hmac,
       code_ciphertext, code_iv, code_auth_tag, upload_expires_at, completed_at, expires_at
     ) VALUES (
       $1, $2, $3, 'COMPLETED', 'old-share.bin', 1024, 1,
       0, $4, $5, 1, $6,
       '\\x0102'::bytea, '\\x0102030405060708090a0b0c'::bytea, '\\x0102030405060708090a0b0c0d0e0f10'::bytea,
       now() - interval '2 hours', now() - interval '2 hours', now() - interval '5 minutes'
     )`,
    [expCompId, userB.userId, crypto.randomUUID(), 'a'.repeat(64), expObjKey, crypto.randomBytes(32).toString('hex')]
  );
  await pool.query(
    `INSERT INTO transfers (
       id, user_id, idempotency_key, status, filename, declared_size, total_parts,
       file_last_modified, partial_hash, object_key, expiry_hours, upload_expires_at
     ) VALUES (
       $1, $2, $3, 'COMPLETING', 'stale-completing.bin', 2048, 1,
       0, $4, $5, 1, now() - interval '5 minutes'
     )`,
    [expIncompId, userB.userId, crypto.randomUUID(), 'b'.repeat(64), `transfers/${userB.userId}/${expIncompId}`]
  );

  const clean1 = await apiJson('GET', '/api/internal/cleanup', null, undefined, {
    Authorization: `Bearer ${process.env.CRON_SECRET}`,
  });
  assert.equal(clean1.status, 200);
  assert.ok(clean1.json.expiredSharesDeleted >= 1);
  assert.ok(clean1.json.expiredUploadsAborted >= 1);

  const clean2 = await apiJson('GET', '/api/internal/cleanup', null, undefined, {
    Authorization: `Bearer ${process.env.CRON_SECRET}`,
  });
  assert.equal(clean2.status, 200);
  assert.equal(clean2.json.expiredSharesDeleted, 0);
  assert.equal(clean2.json.expiredUploadsAborted, 0);

  const bQuotaAfter = (await pool.query('SELECT used_bytes, reserved_bytes, active_uploads FROM user_quotas WHERE user_id = $1', [userB.userId])).rows[0];
  assert.equal(Number(bQuotaAfter.used_bytes), 0);
  assert.equal(Number(bQuotaAfter.reserved_bytes), 0);
  assert.equal(Number(bQuotaAfter.active_uploads), 0);

  const expCompRow = (await pool.query('SELECT status, code_ciphertext, object_deleted_at, quota_released_at FROM transfers WHERE id = $1', [expCompId])).rows[0];
  assert.equal(expCompRow.status, 'EXPIRED');
  assert.equal(expCompRow.code_ciphertext, null);
  assert.ok(expCompRow.object_deleted_at !== null);
  assert.ok(expCompRow.quota_released_at !== null);
  console.log('PASS 8 (Cron + Fix 4 + Fix 8): Cleanup reclaimed expired share & COMPLETING upload idempotently:', clean1.json);

  console.log('\n=== PHASE 4 INTEGRATION & BROWSER SUITE: ALL 8 CHECKS PASSED ===');
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill('SIGTERM');

  for (const key of createdKeys) {
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key })).catch(() => {});
  }
  for (const up of openUploads) {
    if (up.uploadId) {
      await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: up.key, UploadId: up.uploadId })).catch(() => {});
    }
  }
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
  await pool.query(`DELETE FROM rate_limits`);
  await pool.end();
}
