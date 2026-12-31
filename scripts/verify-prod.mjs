import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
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

const APP_URL = 'https://beggingforbytes.vercel.app';
const APP_HOST = 'beggingforbytes.vercel.app';
const MIB = 1024 * 1024;
const PART_SIZE = 8 * MIB;
const SLICE_64K = 64 * 1024;
const md5Hex = (b) => crypto.createHash('md5').update(b).digest('hex');
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

function computeFingerprint(buf) {
  const h = crypto.createHash('sha256');
  if (buf.length <= SLICE_64K * 3) {
    h.update(buf);
  } else {
    const midStart = Math.floor(buf.length / 2) - SLICE_64K / 2;
    h.update(buf.subarray(0, SLICE_64K));
    h.update(buf.subarray(midStart, midStart + SLICE_64K));
    h.update(buf.subarray(buf.length - SLICE_64K));
  }
  return h.digest('hex');
}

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
const SCRATCH_DIR = path.join(os.tmpdir(), `bfb-prod-verify-${Date.now()}`);
fs.mkdirSync(SCRATCH_DIR, { recursive: true });

async function createProdTestUser(label) {
  const userId = `prodv_${label}_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const sessionId = `sess_${crypto.randomUUID().replace(/-/g, '')}`;
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + 3600_000);
  await pool.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified") VALUES ($1, $2, $3, true)`,
    [userId, `ProdVerify ${label}`, `${userId}@example.test`]
  );
  await pool.query(
    `INSERT INTO "session" ("id", "expiresAt", "token", "userId") VALUES ($1, $2, $3, $4)`,
    [sessionId, expiresAt, rawToken, userId]
  );
  const sig = await makeSignature(rawToken, process.env.BETTER_AUTH_SECRET);
  const signedVal = encodeURIComponent(`${rawToken}.${sig}`);
  // Production HTTPS cookies on Better Auth use the __Secure- prefix!
  return {
    userId,
    cookieName: '__Secure-better-auth.session_token',
    cookieValue: signedVal,
    cookieHeader: `__Secure-better-auth.session_token=${signedVal}`,
  };
}

async function apiJson(method, pathname, cookie, body, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${APP_URL}${pathname}`, {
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

let browser;
const createdUserIds = [];
const createdKeys = [];
const openUploads = [];
const rlKeysBefore = new Set();

try {
  const rlExisting = await pool.query('SELECT bucket_key FROM rate_limits');
  for (const r of rlExisting.rows) rlKeysBefore.add(r.bucket_key);

  const userA = await createProdTestUser('A');
  const userB = await createProdTestUser('B');
  createdUserIds.push(userA.userId, userB.userId);

  // Check 0: Live unauthenticated checks & cron auth
  assert.equal((await apiJson('GET', '/api/transfers', null)).status, 401);
  assert.equal((await apiJson('GET', '/api/internal/cleanup', null)).status, 401);
  const cronRes = await apiJson('GET', '/api/internal/cleanup', null, undefined, {
    Authorization: `Bearer ${process.env.CRON_SECRET}`,
  });
  assert.equal(cronRes.status, 200);
  assert.equal(cronRes.json.ok, true);
  assert.equal(cronRes.json.errors, 0);
  console.log('PASS PROD-0: Unauth 401 & live GET /api/internal/cleanup 200:', cronRes.json);

  // Check 3: Parallel double-submit /start & /complete idempotency on live prod
  const buf24 = crypto.randomBytes(24 * MIB);
  const file24Path = path.join(SCRATCH_DIR, 'prod-24m.bin');
  fs.writeFileSync(file24Path, buf24);
  const sha24 = sha256Hex(buf24);

  const idemKey = crypto.randomUUID();
  const startPayload = {
    idempotencyKey: idemKey,
    filename: 'prod-24m.bin',
    sizeBytes: buf24.length,
    lastModified: Math.trunc(fs.statSync(file24Path).mtimeMs),
    partialHash: computeFingerprint(buf24),
    expiryHours: 1,
  };
  const [st1, st2] = await Promise.all([
    apiJson('POST', '/api/uploads/start', userA.cookieHeader, startPayload),
    apiJson('POST', '/api/uploads/start', userA.cookieHeader, startPayload),
  ]);
  assert.ok([200, 201].includes(st1.status) && [200, 201].includes(st2.status), `start statuses ${st1.status}, ${st2.status}`);
  assert.equal(st1.json.transferId, st2.json.transferId);
  const tid = st1.json.transferId;
  const row = (await pool.query('SELECT object_key, r2_upload_id FROM transfers WHERE id = $1', [tid])).rows[0];
  createdKeys.push(row.object_key);
  openUploads.push({ key: row.object_key, uploadId: row.r2_upload_id });
  const q1 = (await pool.query('SELECT reserved_bytes, active_uploads FROM user_quotas WHERE user_id = $1', [userA.userId])).rows[0];
  assert.equal(Number(q1.reserved_bytes), buf24.length);
  assert.equal(Number(q1.active_uploads), 1);
  console.log('PASS PROD-3a: Live parallel /start idempotency -> same transferId, reserved once:', {
    statuses: [st1.status, st2.status],
    reservedBytes: Number(q1.reserved_bytes),
  });

  // Pre-upload Part 1 only (so browser Resume skips Part 1 and uploads Parts 2 & 3 via real prod CORS!)
  const sign1 = await apiJson('POST', `/api/uploads/${tid}/parts/sign`, userA.cookieHeader, { partNumbers: [1] });
  assert.equal(sign1.status, 200);
  const put1 = await fetch(sign1.json.urls[0].url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: buf24.subarray(0, PART_SIZE),
  });
  assert.equal(put1.status, 200);

  // Check 1, 2, 4 in real Chrome against https://beggingforbytes.vercel.app!
  browser = await chromium.launch({
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless: true,
  });
  const context = await browser.newContext();
  await context.addCookies([
    {
      name: userA.cookieName,
      value: userA.cookieValue,
      domain: APP_HOST,
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    },
  ]);

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto(`${APP_URL}/upload`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('text=1 / 3 parts uploaded', { timeout: 25_000 }).catch(async (err) => {
    console.error('PROD page url:', page.url(), 'text:', (await page.locator('body').innerText().catch(() => '')).slice(0, 500));
    throw err;
  });

  // Check 4: Web Lock across 2 tabs on live prod
  const page2 = await context.newPage();
  await page2.goto(`${APP_URL}/upload`, { waitUntil: 'domcontentloaded' });
  await page2.waitForSelector('text=1 / 3 parts uploaded', { timeout: 25_000 });
  const tab2Reqs = [];
  page2.on('request', (req) => {
    if (req.url().includes(`/api/uploads/${tid}/`) || (req.method() === 'PUT' && req.url().includes('r2.cloudflarestorage.com'))) {
      tab2Reqs.push(`${req.method()} ${req.url()}`);
    }
  });
  await page.evaluate((id) => {
    window.__pLock = new Promise((res) => { window.__pUnlock = res; });
    navigator.locks.request(`relay-upload:${id}`, () => window.__pLock);
  }, tid);
  await new Promise((r) => setTimeout(r, 200));
  await page2.locator('section[aria-label="Incomplete uploads"] input[type="file"]').first().setInputFiles(file24Path);
  await page2.waitForSelector('text=Active in another tab', { timeout: 5_000 });
  assert.equal(tab2Reqs.length, 0);
  await page.evaluate(() => window.__pUnlock?.());
  await page2.close();
  console.log('PASS PROD-4: Live Web Lock blocked Tab 2 with 0 requests');

  // Check 2 + real prod CORS R2 PUT + offline cut & auto-resume!
  const resumePuts = [];
  let cutOnce = false;
  page.on('request', async (req) => {
    if (req.method() === 'PUT' && req.url().includes('r2.cloudflarestorage.com')) {
      resumePuts.push(new URL(req.url()).searchParams.get('partNumber'));
      if (!cutOnce) {
        cutOnce = true;
        await context.setOffline(true);
        await page.evaluate(() => window.dispatchEvent(new Event('offline'))).catch(() => {});
        setTimeout(async () => {
          await context.setOffline(false);
          await page.evaluate(() => window.dispatchEvent(new Event('online'))).catch(() => {});
        }, 1200);
      }
    }
  });
  await page.locator('section[aria-label="Incomplete uploads"] input[type="file"]').first().setInputFiles(file24Path);
  await page.waitForSelector('text=Verified & Ready', { timeout: 90_000 });
  assert.ok(!resumePuts.includes('1'), `Part 1 must be skipped on resume! PUTs: ${resumePuts}`);
  assert.ok(resumePuts.includes('2') && resumePuts.includes('3'), `Parts 2 & 3 must be uploaded! PUTs: ${resumePuts}`);
  const receiptBody = await page.locator('body').innerText();
  assert.ok(receiptBody.includes(sha24), 'Live ShareReadyCard SHA-256 must match');
  const code = receiptBody.match(/[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}/)[0];
  console.log('PASS PROD-1/2: Live prod CORS resume skipped Part 1, survived offline cut, completed with SHA-256:', {
    code,
    putParts: resumePuts,
  });

  // Check 3b: Replay /complete twice -> identical code & quota moved once
  const partsPayload = [0, 1, 2].map((i) => ({
    partNumber: i + 1,
    md5Hex: md5Hex(buf24.subarray(i * PART_SIZE, (i + 1) * PART_SIZE)),
  }));
  const [cA, cB] = await Promise.all([
    apiJson('POST', `/api/uploads/${tid}/complete`, userA.cookieHeader, { sha256Hex: sha24, parts: partsPayload }),
    apiJson('POST', `/api/uploads/${tid}/complete`, userA.cookieHeader, { sha256Hex: sha24, parts: partsPayload }),
  ]);
  assert.equal(cA.status, 200);
  assert.equal(cB.status, 200);
  assert.equal(cA.json.code, code);
  assert.equal(cB.json.code, code);
  const qDone = (await pool.query('SELECT used_bytes, reserved_bytes, active_uploads FROM user_quotas WHERE user_id = $1', [userA.userId])).rows[0];
  assert.equal(Number(qDone.used_bytes), buf24.length);
  assert.equal(Number(qDone.reserved_bytes), 0);
  assert.equal(Number(qDone.active_uploads), 0);
  console.log('PASS PROD-3b: Live /complete replay returned identical code & exact quota');

  // Check 6: Cross-user unauthorized access (User B -> User A's transferId) -> 404 everywhere
  const crossEndpoints = [
    ['GET', `/api/uploads/${tid}/parts`],
    ['POST', `/api/uploads/${tid}/parts/sign`, {}],
    ['POST', `/api/uploads/${tid}/complete`, {}],
    ['POST', `/api/uploads/${tid}/abort`, {}],
    ['GET', `/api/transfers/${tid}/code`],
    ['POST', `/api/transfers/${tid}/revoke`, {}],
  ];
  const crossStatuses = [];
  for (const [m, p, b] of crossEndpoints) {
    const r = await apiJson(m, p, userB.cookieHeader, b);
    assert.equal(r.status, 404, `Cross-user ${m} ${p} returned ${r.status}`);
    crossStatuses.push(`${m} ${p} -> ${r.status}`);
  }
  console.log('PASS PROD-6: All 6 cross-user endpoints returned 404');

  // Check 5: Redeem -> Range download -> Revoke -> Range resume blocked (404) -> uniform 404
  const redeemRes = await apiJson('POST', '/api/shares/redeem', null, { code });
  assert.equal(redeemRes.status, 200);
  const dlUrl = redeemRes.json.downloadUrl;
  const rFirst = await fetch(dlUrl, { headers: { Range: 'bytes=0-1048575' } });
  const rFirstBuf = Buffer.from(await rFirst.arrayBuffer());
  assert.equal(rFirst.status, 206);
  assert.equal(rFirstBuf.length, 1048576);
  assert.ok((rFirst.headers.get('content-disposition') ?? '').startsWith('attachment;'));
  assert.equal(rFirst.headers.get('x-content-type-options'), null);

  // Revoke from live API
  const revRes = await apiJson('POST', `/api/transfers/${tid}/revoke`, userA.cookieHeader);
  assert.equal(revRes.status, 200);
  assert.equal(revRes.json.status, 'REVOKED');
  assert.equal(revRes.json.storageReclaimed, true);

  const rAfter = await fetch(dlUrl, { headers: { Range: 'bytes=1048576-2097151' } });
  assert.equal(rAfter.status, 404);

  const revTry = await apiJson('POST', '/api/shares/redeem', null, { code });
  const bogTry = await apiJson('POST', '/api/shares/redeem', null, { code: '00000-00000' });
  assert.equal(revTry.status, 404);
  assert.equal(bogTry.status, 404);
  assert.equal(revTry.text, bogTry.text);

  const revDb = (await pool.query('SELECT code_ciphertext, quota_released_at FROM transfers WHERE id = $1', [tid])).rows[0];
  assert.equal(revDb.code_ciphertext, null);
  assert.ok(revDb.quota_released_at !== null);
  console.log('PASS PROD-5: Redeem 206, revoke 200, post-revoke Range 404, uniform 404, ciphertext wiped');

  // Check 7: Live production rate limit (we already had 2 fails above -> next 8 return 404, 11-12 return 429!)
  const rlStatuses = [];
  for (let i = 1; i <= 10; i++) {
    const r = await apiJson('POST', '/api/shares/redeem', null, { code: '99999-99999' });
    rlStatuses.push(r.status);
  }
  assert.deepEqual(rlStatuses, [404, 404, 404, 404, 404, 404, 404, 404, 429, 429], `Unexpected rate limit sequence: ${rlStatuses}`);
  console.log('PASS PROD-7: Live rate limit after 2 prior fails (8x 404, then 2x 429):', rlStatuses);

  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join(' | ')}`);
  console.log('\n=== PHASE 5 LIVE PRODUCTION VERIFICATION: ALL CHECKS PASSED ===');
} finally {
  if (browser) await browser.close().catch(() => {});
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
  // Remove only rate_limits buckets created during this verification run so user IP isn't blocked
  const rlAll = await pool.query('SELECT bucket_key FROM rate_limits');
  for (const r of rlAll.rows) {
    if (!rlKeysBefore.has(r.bucket_key)) {
      await pool.query('DELETE FROM rate_limits WHERE bucket_key = $1', [r.bucket_key]);
    }
  }

  // Final orphan audit on R2 + global_quota
  const objs = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET }));
  const mpu = await s3.send(new ListMultipartUploadsCommand({ Bucket: BUCKET }));
  const gq = await pool.query('SELECT used_bytes, reserved_bytes FROM global_quota WHERE id = 1');
  console.log('FINAL AUDIT:', {
    r2Objects: (objs.Contents ?? []).length,
    r2OpenMultipartUploads: (mpu.Uploads ?? []).length,
    globalQuota: gq.rows[0],
  });
  await pool.end();
  fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
}
