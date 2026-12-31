import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { makeSignature } from 'better-auth/crypto';
import { Pool } from 'pg';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');

const REPO_ROOT = process.cwd();
const SCRATCH_DIR = path.join(os.tmpdir(), `bfb-phase3-e2e-${Date.now()}`);
fs.mkdirSync(SCRATCH_DIR, { recursive: true });

for (const rawLine of fs.readFileSync(path.join(REPO_ROOT, '.env.local'), 'utf8').split(/\r?\n/)) {
  const line = rawLine.trim();
  if (!line || line.startsWith('#')) continue;
  const eq = line.indexOf('=');
  if (eq === -1) continue;
  const k = line.slice(0, eq).trim();
  const v = line.slice(eq + 1).trim();
  if (!process.env[k]) process.env[k] = v;
}

const PORT = 3000;
const BASE_URL = `http://localhost:${PORT}`;
const MIB = 1024 * 1024;
const PART_SIZE = 8 * MIB;
const SLICE_64K = 64 * 1024;

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function computeFingerprintNode(buf) {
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

async function waitForServer(url, timeoutMs = 25_000) {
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
  throw new Error('Timed out waiting for Next.js server');
}

async function createTestUser() {
  const userId = `test_e2e_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const sessionId = `sess_${crypto.randomUUID().replace(/-/g, '')}`;
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + 3600_000);
  await pool.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified") VALUES ($1, $2, $3, true)`,
    [userId, 'Test E2E', `${userId}@example.test`]
  );
  await pool.query(
    `INSERT INTO "session" ("id", "expiresAt", "token", "userId") VALUES ($1, $2, $3, $4)`,
    [sessionId, expiresAt, rawToken, userId]
  );
  const sig = await makeSignature(rawToken, process.env.BETTER_AUTH_SECRET);
  return {
    userId,
    cookieHeader: `better-auth.session_token=${encodeURIComponent(`${rawToken}.${sig}`)}`,
    cookieValue: encodeURIComponent(`${rawToken}.${sig}`),
  };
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
  console.log('Server ready on', BASE_URL);

  const user = await createTestUser();
  createdUserIds.push(user.userId);

  const buf24 = crypto.randomBytes(24 * MIB);
  const buf24Decoy = crypto.randomBytes(24 * MIB);
  const buf16 = crypto.randomBytes(16 * MIB);
  const file24Path = path.join(SCRATCH_DIR, 'sample-24m.bin');
  const decoySub = path.join(SCRATCH_DIR, 'decoy');
  fs.mkdirSync(decoySub, { recursive: true });
  const decoySameNamePath = path.join(decoySub, 'sample-24m.bin');
  const file16Path = path.join(SCRATCH_DIR, 'repair-16m.bin');
  fs.writeFileSync(file24Path, buf24);
  fs.writeFileSync(decoySameNamePath, buf24Decoy);
  fs.writeFileSync(file16Path, buf16);

  const expectedSha24 = sha256Hex(buf24);
  const expectedSha16 = sha256Hex(buf16);

  browser = await chromium.launch({
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless: true,
  });

  const context = await browser.newContext();
  await context.addCookies([
    {
      name: 'better-auth.session_token',
      value: user.cookieValue,
      domain: 'localhost',
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);

  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const reqLog = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('requestfailed', (req) => reqLog.push(`FAIL ${req.method()} ${req.url().slice(0, 90)} -> ${req.failure()?.errorText}`));
  page.on('response', (res) => {
    if (res.url().includes('/api/uploads') || res.url().includes('r2.cloudflarestorage.com')) {
      reqLog.push(`RES  ${res.status()} ${res.request().method()} ${res.url().slice(0, 90)}`);
    }
  });

  // === SCENARIO A: Real Chrome upload with mid-PUT offline pause & auto-resume + SHA-256 + local SVG QR ===
  let wentOffline = false;
  const onFirstPut = async (req) => {
    if (!wentOffline && req.method() === 'PUT' && req.url().includes('r2.cloudflarestorage.com')) {
      wentOffline = true;
      await context.setOffline(true);
      await page.evaluate(() => window.dispatchEvent(new Event('offline'))).catch(() => {});
    }
  };
  page.on('request', onFirstPut);

  await page.goto(`${BASE_URL}/upload`, { waitUntil: 'networkidle' });
  await page.setInputFiles('input[type="file"]', file24Path);
  await page.getByRole('button', { name: 'Start verified upload' }).click();

  await page.waitForSelector('text=Network offline', { timeout: 20_000 });
  page.off('request', onFirstPut);
  assert.equal(await page.locator('text=Verified & Ready').count(), 0, 'Must NOT show ready while offline');
  console.log('PASS A1: Real Chrome mid-PUT offline cut paused cleanly without fake completion');

  await new Promise((r) => setTimeout(r, 800));
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));

  await page.waitForSelector('text=Verified & Ready', { timeout: 30_000 }).catch(async (err) => {
    console.error('DIAG body text:\n', await page.locator('body').innerText().catch(() => '<none>'));
    console.error('DIAG consoleErrors:\n', consoleErrors);
    console.error('DIAG pageErrors:\n', pageErrors);
    console.error('DIAG reqLog:\n', reqLog);
    throw err;
  });
  const receiptTextA = await page.locator('body').innerText();
  assert.ok(receiptTextA.includes(expectedSha24), 'SHA-256 on ShareReadyCard must match original file');
  const codeMatchA = receiptTextA.match(/[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}/);
  assert.ok(codeMatchA, 'Must display Crockford Base32 code');

  const rowsA = (await pool.query('SELECT object_key FROM transfers WHERE user_id = $1', [user.userId])).rows;
  for (const r of rowsA) createdKeys.push(r.object_key);

  await page.getByRole('button', { name: 'Show QR' }).click();
  await page.waitForSelector('[role="dialog"] svg', { timeout: 5_000 });
  await page.getByRole('button', { name: 'Close QR code dialog' }).click();
  console.log('PASS A2: Auto-resumed after online, completed with matching SHA-256 & local SVG QR:', {
    code: codeMatchA[0],
  });

  // === SCENARIO B: Reload & Resume on COMPLETING row (Fix 4), wrong-file reject, Web Locks, skip Parts 1 & 2 ===
  const startRes = await fetch(`${BASE_URL}/api/uploads/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookieHeader },
    body: JSON.stringify({
      idempotencyKey: crypto.randomUUID(),
      filename: 'sample-24m.bin',
      sizeBytes: buf24.length,
      lastModified: Math.trunc(fs.statSync(file24Path).mtimeMs),
      partialHash: computeFingerprintNode(buf24),
      expiryHours: 24,
    }),
  });
  const startJson = await startRes.json();
  assert.equal(startRes.status, 201, `Expected 201 seeding resume transfer, got ${startRes.status}: ${JSON.stringify(startJson)}`);
  const tid2 = startJson.transferId;
  const row2 = (await pool.query('SELECT object_key, r2_upload_id FROM transfers WHERE id = $1', [tid2])).rows[0];
  createdKeys.push(row2.object_key);
  openUploads.push({ key: row2.object_key, uploadId: row2.r2_upload_id });

  const signRes = await fetch(`${BASE_URL}/api/uploads/${tid2}/parts/sign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookieHeader },
    body: JSON.stringify({ partNumbers: [1, 2] }),
  });
  const signJson = await signRes.json();
  assert.equal(signRes.status, 200);
  for (let i = 0; i < 2; i++) {
    const slice = buf24.subarray(i * PART_SIZE, (i + 1) * PART_SIZE);
    const pr = await fetch(signJson.urls[i].url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: slice,
    });
    assert.equal(pr.status, 200);
  }
  await pool.query("UPDATE transfers SET status = 'COMPLETING' WHERE id = $1", [tid2]);

  await page.goto(`${BASE_URL}/upload`, { waitUntil: 'networkidle' });
  await page.waitForSelector('text=FINALIZING PENDING', { timeout: 10_000 });
  await page.waitForSelector('text=2 / 3 parts uploaded', { timeout: 10_000 });
  console.log('PASS B1 (Fix 4): ResumeBanner displays COMPLETING row with 2 / 3 parts uploaded from R2 ListParts');

  const badFilePuts = [];
  const onBadReq = (req) => {
    if (req.method() === 'PUT' && req.url().includes('r2.cloudflarestorage.com')) {
      badFilePuts.push(req.url());
    }
  };
  page.on('request', onBadReq);
  await page.locator('section[aria-label="Incomplete uploads"] input[type="file"]').first().setInputFiles(decoySameNamePath);
  await page.waitForSelector('text=fingerprint mismatch', { timeout: 10_000 });
  page.off('request', onBadReq);
  assert.equal(badFilePuts.length, 0, 'Wrong file must upload ZERO bytes');
  console.log('PASS B2: Wrong file (same name & size, different contents) rejected via partialHash with 0 PUTs');

  // Web Locks across 2 tabs
  const page2 = await context.newPage();
  const tab2Requests = [];
  page2.on('request', (req) => {
    const u = req.url();
    if (u.includes(`/api/uploads/${tid2}/`) || (req.method() === 'PUT' && u.includes('r2.cloudflarestorage.com'))) {
      tab2Requests.push(`${req.method()} ${u}`);
    }
  });
  await page2.goto(`${BASE_URL}/upload`, { waitUntil: 'networkidle' });
  await page2.waitForSelector('text=FINALIZING PENDING', { timeout: 10_000 });
  tab2Requests.length = 0; // Reset after initial ResumeBanner ListParts load

  await page.evaluate((tid) => {
    window.__testLockHeld = new Promise((res) => { window.__releaseTestLock = res; });
    navigator.locks.request(`relay-upload:${tid}`, () => window.__testLockHeld);
  }, tid2);
  await new Promise((r) => setTimeout(r, 200));

  await page2.locator('section[aria-label="Incomplete uploads"] input[type="file"]').first().setInputFiles(file24Path);
  await page2.waitForSelector('text=Active in another tab', { timeout: 5_000 });
  assert.equal(tab2Requests.length, 0, `Tab 2 must send ZERO upload/sign/parts requests on resume, sent: ${tab2Requests}`);
  console.log('PASS B3 (Web Locks): Tab 2 blocked cleanly with 0 /parts, /parts/sign, or R2 PUT requests');

  await page.evaluate(() => window.__releaseTestLock?.());
  await page2.close();
  await new Promise((r) => setTimeout(r, 200));

  await page.goto(`${BASE_URL}/upload`, { waitUntil: 'networkidle' });
  await page.waitForSelector('text=2 / 3 parts uploaded', { timeout: 10_000 });
  const resumePutPartNumbers = [];
  const onResumeReq = (req) => {
    if (req.method() === 'PUT' && req.url().includes('r2.cloudflarestorage.com')) {
      resumePutPartNumbers.push(new URL(req.url()).searchParams.get('partNumber'));
    }
  };
  page.on('request', onResumeReq);
  await page.locator('section[aria-label="Incomplete uploads"] input[type="file"]').first().setInputFiles(file24Path);
  await page.waitForSelector('text=Verified & Ready', { timeout: 30_000 }).catch(async (err) => {
    console.error('DIAG body text:\n', await page.locator('body').innerText().catch(() => '<none>'));
    console.error('DIAG consoleErrors:\n', consoleErrors);
    console.error('DIAG pageErrors:\n', pageErrors);
    console.error('DIAG reqLog:\n', reqLog);
    throw err;
  });
  page.off('request', onResumeReq);
  assert.deepEqual(resumePutPartNumbers, ['3'], `Expected ONLY part 3 PUT on resume, got ${JSON.stringify(resumePutPartNumbers)}`);
  const resumeText = await page.locator('body').innerText();
  assert.ok(resumeText.includes(expectedSha24), 'Resumed transfer SHA-256 must match');
  console.log('PASS B4: Resume verified Parts 1 & 2 MD5s and uploaded ONLY partNumber=3:', resumePutPartNumbers);

  // === SCENARIO C: Fix 5 (422 bad part -> UI re-uploads ONLY part 2 and finishes!) ===
  await page.getByRole('button', { name: 'Send another file' }).click();
  let completeAttempts = 0;
  const repairPutsAfter422 = [];
  let saw422 = false;
  await page.route('**/api/uploads/*/complete', async (route) => {
    completeAttempts += 1;
    if (completeAttempts === 1) {
      saw422 = true;
      await route.fulfill({
        status: 422,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'INTEGRITY_CHECK_FAILED',
          message: 'Part 2 failed server checksum verification.',
          details: {
            missingParts: [],
            badParts: [{ partNumber: 2, reason: 'ETAG_MISMATCH', expectedSize: PART_SIZE, actualSize: PART_SIZE }],
          },
        }),
      });
    } else {
      await route.continue();
    }
  });
  const onRepairReq = (req) => {
    if (saw422 && req.method() === 'PUT' && req.url().includes('r2.cloudflarestorage.com')) {
      repairPutsAfter422.push(new URL(req.url()).searchParams.get('partNumber'));
    }
  };
  page.on('request', onRepairReq);

  await page.setInputFiles('input[type="file"]', file16Path);
  await page.getByRole('button', { name: 'Start verified upload' }).click();
  await page.waitForSelector('text=Verified & Ready', { timeout: 30_000 }).catch(async (err) => {
    console.error('DIAG body text:\n', await page.locator('body').innerText().catch(() => '<none>'));
    console.error('DIAG consoleErrors:\n', consoleErrors);
    console.error('DIAG pageErrors:\n', pageErrors);
    console.error('DIAG reqLog:\n', reqLog);
    throw err;
  });
  page.off('request', onRepairReq);
  await page.unroute('**/api/uploads/*/complete');

  assert.equal(completeAttempts, 2, 'Expected 2 /complete attempts');
  assert.deepEqual(repairPutsAfter422, ['2'], `Expected ONLY part 2 re-uploaded after 422, got ${JSON.stringify(repairPutsAfter422)}`);
  const repairText = await page.locator('body').innerText();
  assert.ok(repairText.includes(expectedSha16), 'Repaired transfer SHA-256 must match');
  console.log('PASS C (Fix 5): After 422 INTEGRITY_CHECK_FAILED on part 2, UI re-uploaded ONLY part 2 and completed:', {
    completeAttempts,
    reUploadedParts: repairPutsAfter422,
  });

  const allRows = (await pool.query('SELECT object_key FROM transfers WHERE user_id = $1', [user.userId])).rows;
  for (const r of allRows) {
    if (!createdKeys.includes(r.object_key)) createdKeys.push(r.object_key);
  }

  // === SCENARIO D: ResumeBanner Cancel (non-optimistic abort releasing quota) ===
  const abortSeed = await fetch(`${BASE_URL}/api/uploads/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookieHeader },
    body: JSON.stringify({
      idempotencyKey: crypto.randomUUID(),
      filename: 'cancel-me.bin',
      sizeBytes: 8 * MIB,
      lastModified: 1735560000000,
      partialHash: '1'.repeat(64),
      expiryHours: 1,
    }),
  });
  const abortSeedJson = await abortSeed.json();
  assert.equal(abortSeed.status, 201);
  await page.goto(`${BASE_URL}/upload`, { waitUntil: 'networkidle' });
  await page.waitForSelector('text=cancel-me.bin', { timeout: 10_000 });
  await page.getByRole('button', { name: 'Cancel upload' }).click();
  await page.waitForSelector('text=cancel-me.bin', { state: 'detached', timeout: 10_000 });
  const abortedRow = (await pool.query('SELECT status, quota_released_at FROM transfers WHERE id = $1', [abortSeedJson.transferId])).rows[0];
  assert.equal(abortedRow.status, 'ABORTED');
  assert.ok(abortedRow.quota_released_at !== null);
  console.log('PASS D: ResumeBanner Cancel confirmed ABORTED and released quota in Neon');

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(' | ')}`);
  const unexpectedConsole = consoleErrors.filter(
    (e) => !e.includes('422') && !e.includes('ERR_INTERNET_DISCONNECTED') && !e.includes('ERR_FAILED')
  );
  console.log('Unexpected console errors:', unexpectedConsole);
  console.log('\n=== PHASE 3 REAL-CHROME E2E SUITE: ALL SCENARIOS PASSED ===');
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
  await pool.end();
  fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
}
