import { cleanupFixtures, s3, testUser, requestJson } from './test-support.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { Pool } from 'pg';

if (!process.argv.includes('--live')) throw new Error('Pass --live to exercise the production app.');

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
const SCRATCH_DIR = path.join(os.tmpdir(), `bfb-prod-verify-${Date.now()}`);
fs.mkdirSync(SCRATCH_DIR, { recursive: true });

let browser;
const apiJson = requestJson.bind(null, APP_URL);
const createdUserIds = [];

try {
  const due = await pool.query(
    "SELECT 1 FROM transfers WHERE quota_released_at IS NULL AND (status IN ('REVOKED','EXPIRED','ABORTING','FAILED') OR COALESCE(expires_at,upload_expires_at) <= now() + interval '5 minutes') LIMIT 1"
  );
  assert.equal(due.rowCount, 0, 'Defer live upload until normal cleanup has handled unrelated transfers.');
  const userA = await testUser(pool, 'A', true);
  createdUserIds.push(userA.userId);
  const userB = await testUser(pool, 'B', true);
  createdUserIds.push(userB.userId);

  // Check 0: Live unauthenticated checks & cron auth
  assert.equal((await apiJson('GET', '/api/transfers', null)).status, 401);
  assert.equal((await apiJson('GET', '/api/internal/cleanup', null)).status, 401);
  console.log('PASS PROD-0: Unauthenticated history and cleanup denied');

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
    sha256Hex: sha24,
    expiryHours: 1,
  };
  const [st1, st2] = await Promise.all([
    apiJson('POST', '/api/uploads/start', userA.cookieHeader, startPayload),
    apiJson('POST', '/api/uploads/start', userA.cookieHeader, startPayload),
  ]);
  assert.ok(
    [200, 201].includes(st1.status) && [200, 201].includes(st2.status),
    `start statuses ${st1.status}, ${st2.status}`
  );
  assert.equal(st1.json.transferId, st2.json.transferId);
  const tid = st1.json.transferId;
  const q1 = (
    await pool.query('SELECT reserved_bytes, active_uploads FROM user_quotas WHERE user_id = $1', [
      userA.userId,
    ])
  ).rows[0];
  assert.equal(Number(q1.reserved_bytes), buf24.length);
  assert.equal(Number(q1.active_uploads), 1);
  console.log('PASS PROD-3a: Live parallel /start idempotency -> same transferId, reserved once:', {
    statuses: [st1.status, st2.status],
    reservedBytes: Number(q1.reserved_bytes),
  });

  // Pre-upload Part 1 only (so browser Resume skips Part 1 and uploads Parts 2 & 3 via real prod CORS!)
  const sign1 = await apiJson('POST', `/api/uploads/${tid}/parts/sign`, userA.cookieHeader, {
    partNumbers: [1],
  });
  assert.equal(sign1.status, 200);
  const put1 = await fetch(sign1.json.urls[0].url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: buf24.subarray(0, PART_SIZE),
  });
  assert.equal(put1.status, 200);

  // Check 1, 2, 4 in real Chrome against https://beggingforbytes.vercel.app!
  browser = await chromium.launch({
    channel: 'chrome',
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
  await page.waitForSelector('text=1 / 3 parts uploaded', { timeout: 25_000 });

  // Check 4: Web Lock across 2 tabs on live prod
  const page2 = await context.newPage();
  await page2.goto(`${APP_URL}/upload`, { waitUntil: 'domcontentloaded' });
  await page2.waitForSelector('text=1 / 3 parts uploaded', { timeout: 25_000 });
  const tab2Reqs = [];
  page2.on('request', (req) => {
    if (
      req.url().includes(`/api/uploads/${tid}/`) ||
      (req.method() === 'PUT' && req.url().includes('r2.cloudflarestorage.com'))
    ) {
      tab2Reqs.push(req.method());
    }
  });
  await page.evaluate((id) => {
    window.__pLock = new Promise((res) => {
      window.__pUnlock = res;
    });
    navigator.locks.request(`relay-upload:${id}`, () => window.__pLock);
  }, tid);
  await new Promise((r) => setTimeout(r, 200));
  await page2
    .locator('section[aria-label="Incomplete uploads"] input[type="file"]')
    .first()
    .setInputFiles(file24Path);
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
  await page
    .locator('section[aria-label="Incomplete uploads"] input[type="file"]')
    .first()
    .setInputFiles(file24Path);
  await page.waitForSelector('text=Verified & Ready', { timeout: 90_000 });
  assert.ok(!resumePuts.includes('1'), `Part 1 must be skipped on resume! PUTs: ${resumePuts}`);
  assert.ok(
    resumePuts.includes('2') && resumePuts.includes('3'),
    `Parts 2 & 3 must be uploaded! PUTs: ${resumePuts}`
  );
  const receiptBody = await page.locator('body').innerText();
  assert.ok(receiptBody.includes(sha24), 'Live ShareReadyCard SHA-256 must match');
  let code = receiptBody.match(/[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}/)[0];
  console.log(
    'PASS PROD-1/2: Live prod CORS resume skipped Part 1, survived offline cut, completed with SHA-256:',
    {
      putParts: resumePuts,
    }
  );

  // Check 3b: Replay /complete twice -> identical code & quota moved once
  const partsPayload = [0, 1, 2].map((i) => ({
    partNumber: i + 1,
    md5Hex: md5Hex(buf24.subarray(i * PART_SIZE, (i + 1) * PART_SIZE)),
  }));
  const [cA, cB] = await Promise.all([
    apiJson('POST', `/api/uploads/${tid}/complete`, userA.cookieHeader, {
      sha256Hex: sha24,
      parts: partsPayload,
    }),
    apiJson('POST', `/api/uploads/${tid}/complete`, userA.cookieHeader, {
      sha256Hex: sha24,
      parts: partsPayload,
    }),
  ]);
  assert.equal(cA.status, 200);
  assert.equal(cB.status, 200);
  assert.ok(cA.json.code === code);
  assert.ok(cB.json.code === code);
  const qDone = (
    await pool.query(
      'SELECT used_bytes, reserved_bytes, active_uploads FROM user_quotas WHERE user_id = $1',
      [userA.userId]
    )
  ).rows[0];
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

  for (const [m, p, b] of crossEndpoints) {
    const r = await apiJson(m, p, userB.cookieHeader, b);
    assert.equal(r.status, 404, `Cross-user ${m} ${p} returned ${r.status}`);
  }
  console.log('PASS PROD-6: All 6 cross-user endpoints returned 404');

  await page.getByRole('button', { name: 'Show QR' }).click();
  await page.locator('[role="dialog"] svg').waitFor();
  await page.keyboard.press('Escape');
  await page.goto(APP_URL + '/dashboard');
  await page.getByRole('searchbox').fill('prod-24m');
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  assert.ok((await page.locator('.receipt-code').innerText()) === code);
  await page.getByRole('button', { name: 'Replace code' }).click();
  await page.getByRole('button', { name: 'Confirm replacement' }).click();
  await page.getByText('Code replaced.', { exact: false }).waitFor();
  const previous = code;
  code = await page.locator('.receipt-code').innerText();
  assert.ok(code !== previous);
  assert.equal((await apiJson('POST', '/api/shares/redeem', null, { code: previous })).status, 404);
  console.log('PASS live QR, history search and replacement invalidate the previous code');

  // An anonymous browser can paste a link and check a saved copy on the device.
  const recipient = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await recipient.goto(APP_URL + '/s');
  await recipient.locator('#redeem-code-input').fill(APP_URL + '/s#' + code);
  await recipient.getByRole('button', { name: 'Retrieve' }).click();
  await recipient.getByText('Ready to download').waitFor();
  assert.ok(await recipient.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  const download = recipient.waitForEvent('download');
  await recipient.getByRole('link', { name: 'Download file' }).click();
  const copy = await download;
  assert.equal(copy.suggestedFilename(), 'prod-24m.bin');
  await recipient.getByLabel('Choose downloaded file').setInputFiles(await copy.path());
  await recipient.getByText(/File verified/).waitFor();
  await recipient.close();
  console.log('PASS live mobile-width receiver verified a real Chrome download');

  // Check 5: Redeem, download ranges and revoke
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
  const bogTry = await apiJson('POST', '/api/shares/redeem', null, { code: 'invalid' });
  assert.equal(revTry.status, 404);
  assert.equal(bogTry.status, 404);
  assert.equal(revTry.text, bogTry.text);

  const revDb = (
    await pool.query('SELECT code_ciphertext, quota_released_at FROM transfers WHERE id = $1', [tid])
  ).rows[0];
  assert.equal(revDb.code_ciphertext, null);
  assert.ok(revDb.quota_released_at !== null);
  console.log('PASS PROD-5: Redeem 206, revoke 200, post-revoke Range 404, uniform 404, ciphertext wiped');

  // Exercise limiter boundaries only in isolated tests to avoid blocking a shared public IP.

  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(APP_URL + '/');
  assert.equal((await apiJson('GET', '/api/transfers', userA.cookieHeader)).status, 401);
  console.log('PASS live sign-out invalidates the sender session');
  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join(' | ')}`);
  console.log('\n=== LIVE PRODUCTION VERIFICATION: ALL CHECKS PASSED ===');
} finally {
  if (browser) await browser.close().catch(() => {});
  await cleanupFixtures(pool, s3, createdUserIds);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM global_quota WHERE id=1 FOR UPDATE');
    await client.query(
      'UPDATE global_quota SET used_bytes=used_bytes-q.u, reserved_bytes=reserved_bytes-q.r FROM ' +
        '(SELECT COALESCE(sum(used_bytes),0) AS u, COALESCE(sum(reserved_bytes),0) AS r FROM user_quotas WHERE user_id=ANY($1::text[])) q WHERE id=1',
      [createdUserIds]
    );
    const removed = await client.query(
      'DELETE FROM "user" WHERE id = ANY($1::text[]) AND email = id || \'@example.test\' RETURNING id',
      [createdUserIds]
    );
    assert.equal(removed.rowCount, createdUserIds.length);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  await pool.end();
  fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
}
