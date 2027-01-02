import { checkPage, checkSignInRecovery } from './check-page.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  cleanupFixtures,
  s3,
  testUser,
  waitForServer,
  isolatedDatabase,
  requestJson,
} from './test-support.mjs';

const REPO_ROOT = process.cwd();

const PORT = 3220;
const BASE_URL = `http://localhost:${PORT}`;
const MIB = 1024 * 1024;
const PART_SIZE = 8 * MIB;
const md5Hex = (b) => crypto.createHash('md5').update(b).digest('hex');
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

const { pool, dispose } = await isolatedDatabase();
const BUCKET = process.env.R2_BUCKET_NAME;

const server = spawn(
  'node',
  [
    '--import',
    './scripts/fail-delete-once.mjs',
    path.join(REPO_ROOT, 'node_modules/next/dist/bin/next'),
    'start',
    '-H',
    '127.0.0.1',
    '-p',
    String(PORT),
  ],
  {
    cwd: REPO_ROOT,
    env: { ...process.env, BETTER_AUTH_URL: BASE_URL, NEXT_PUBLIC_APP_URL: BASE_URL },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
);

let browser;
const apiJson = requestJson.bind(null, BASE_URL);
const createdUserIds = [];

try {
  await waitForServer(BASE_URL, server);
  console.log('Test server ready on', BASE_URL);

  const userA = await testUser(pool, 'p4_A');
  const userB = await testUser(pool, 'p4_B');
  createdUserIds.push(userA.userId, userB.userId);

  // 1. Unauthenticated cron & transfer endpoints -> 401
  assert.equal((await apiJson('GET', '/api/internal/cleanup', null)).status, 401);
  assert.equal(
    (await apiJson('GET', '/api/internal/cleanup', null, undefined, { Authorization: 'Bearer wrong' }))
      .status,
    401
  );
  assert.equal(
    (await apiJson('GET', '/api/transfers/00000000-0000-0000-0000-000000000000/code', null)).status,
    401
  );
  assert.equal(
    (await apiJson('POST', '/api/transfers/00000000-0000-0000-0000-000000000000/revoke', null)).status,
    401
  );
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
  let code = compRes.json.code;
  console.log('PASS 2: Uploaded & completed real 12 MiB share:', { transferId: tid });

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
  assert.ok(ownerCode.json.code === code);
  console.log('PASS 4: Owner GET /api/transfers/[id]/code decrypted matching code');

  // 5. Incognito browser /s#CODE redemption + Range download + SHA-256 + Fallback 2 headers check
  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
  });
  const anonCtx = await browser.newContext();
  const anonPage = await anonCtx.newPage();
  await anonPage.goto(BASE_URL + '/login', { waitUntil: 'networkidle' });
  await checkPage(anonPage, 'login');
  await checkSignInRecovery(anonPage, BASE_URL);
  for (const [provider, host] of [
    ['github', 'github.com'],
    ['google', 'accounts.google.com'],
  ]) {
    if (provider === 'google' && (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET))
      continue;
    const action = await anonCtx.request.post(BASE_URL + '/api/auth/sign-in/social', {
      data: { provider, callbackURL: '/upload', disableRedirect: true },
      headers: { Origin: BASE_URL },
    });
    assert.equal(action.status(), 200);
    const redirect = new URL((await action.json()).url);
    assert.equal(redirect.hostname, host);
    assert.equal(redirect.searchParams.get('redirect_uri'), BASE_URL + '/api/auth/callback/' + provider);
    console.log('PASS OAuth initiation and callback origin', provider);
  }
  const redeemUrls = [];
  anonPage.on('response', async (res) => {
    if (res.url().includes('/api/shares/redeem') && res.status() === 200) {
      redeemUrls.push((await res.json()).downloadUrl);
    }
  });
  await anonPage.goto(`${BASE_URL}/s#${code.toLowerCase()}`, { waitUntil: 'networkidle' });
  await checkPage(anonPage, 'retrieve');
  await anonPage.keyboard.press('Tab');
  await anonPage.keyboard.press('Enter');
  assert.equal(await anonPage.evaluate(() => document.activeElement?.id), 'main');
  const prefilled = await anonPage.locator('#redeem-code-input').inputValue();
  assert.ok(prefilled === code, 'Input must auto-fill from URL #fragment');
  await anonPage.getByRole('button', { name: 'Retrieve' }).click();
  await anonPage.waitForSelector('text=Ready to download', { timeout: 30000 });
  const redeemText = await anonPage.locator('body').innerText();
  assert.ok(redeemText.includes(sha), 'SHA-256 must display on /s');
  assert.ok(redeemText.includes('dispatch-12m.bin'));
  const dlUrl = redeemUrls[0];
  assert.ok(dlUrl && dlUrl.includes('r2.cloudflarestorage.com'), 'Expected direct presigned R2 GET URL');

  await checkPage(anonPage, 'download');
  const picker = anonPage.getByLabel('Choose downloaded file');
  const choose = (buffer) =>
    picker.setInputFiles({ name: 'download.bin', mimeType: 'application/octet-stream', buffer });
  let outgoing = 0;
  const count = (req) => {
    if (['POST', 'PUT'].includes(req.method())) outgoing++;
  };
  anonPage.on('request', count);
  await choose(file12.subarray(0, 12));
  await anonPage.getByText(/Size mismatch/).waitFor();
  await choose(Buffer.alloc(file12.length, 4));
  await anonPage.getByText(/Checksum mismatch/).waitFor();
  await choose(file12);
  await anonPage.getByText(/File verified/).waitFor();
  anonPage.off('request', count);
  assert.equal(outgoing, 0);
  await anonPage.locator('#redeem-code-input').fill('Something else');
  assert.equal(await anonPage.getByText('Download file').count(), 0);
  console.log('PASS device-only verification, truncated, corrupt and matching files, stale link cleared');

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
  const cntAfter = (await pool.query('SELECT download_count FROM transfers WHERE id = $1', [tid])).rows[0]
    .download_count;
  assert.equal(Number(cntAfter), 1);
  // Use a separate test client so this is the total-attempt limit with zero failures.
  const remaining = 600000 - (Date.now() % 600000);
  if (remaining < 30000) await new Promise((resolve) => setTimeout(resolve, remaining + 100));
  const results = await Promise.all(
    Array.from({ length: 31 }, async () => {
      const r = await apiJson('POST', '/api/shares/redeem', null, { code }, { 'x-real-ip': '198.51.100.16' });
      return r.status;
    })
  );
  assert.equal(results.filter((x) => x === 200).length, 30);
  assert.equal(results.filter((x) => x === 429).length, 1);
  assert.equal(
    Number(
      (await pool.query('SELECT download_count FROM transfers WHERE id=$1', [tid])).rows[0].download_count
    ),
    31
  );
  console.log('PASS total redemption budget under concurrency');
  await anonCtx.close();
  console.log(
    'PASS 5: Incognito /s#CODE redeemed, Range 206 + full SHA-256 verified, nosniff absent (Fallback 2), one count per redemption'
  );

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
  await dashPage.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle' });
  await dashPage.waitForSelector('text=dispatch-12m.bin', { timeout: 30000 });
  await checkPage(dashPage, 'history');
  await dashPage.getByRole('searchbox').fill('no match');
  await dashPage.getByText('No matching transfers').waitFor();
  await dashPage.getByRole('searchbox').fill('DISPATCH');
  await dashPage.getByLabel('Filter by status').selectOption('active');
  await dashPage.getByRole('button', { name: 'Share', exact: true }).click();
  await dashPage.getByRole('button', { name: 'Replace code' }).click();
  await dashPage.getByRole('button', { name: 'Confirm replacement' }).click();
  await dashPage.getByText(/Code replaced/).waitFor();
  const oldCode = code;
  code = await dashPage.locator('.receipt-code').innerText();
  assert.ok(oldCode !== code);
  const path = '/api/transfers/' + tid + '/code';
  assert.equal((await apiJson('POST', path, userB.cookieHeader, { currentCode: code })).status, 404);
  assert.equal((await apiJson('POST', path, userA.cookieHeader, { currentCode: oldCode })).status, 409);
  assert.equal(
    (await apiJson('POST', '/api/shares/redeem', null, { code: oldCode }, { 'x-real-ip': '192.0.2.6' }))
      .status,
    404
  );
  assert.equal(
    (await apiJson('POST', '/api/shares/redeem', null, { code }, { 'x-real-ip': '192.0.2.6' })).status,
    200
  );
  assert.equal((await fetch(dlUrl, { headers: { Range: 'bytes=0-0' } })).status, 206);
  await dashPage.keyboard.press('Escape');
  await dashPage.getByLabel('Filter by status').selectOption('all');
  console.log('PASS search, status filters, code replacement, stale tab and ownership');
  await dashPage.getByRole('button', { name: 'Revoke', exact: true }).click();
  await dashPage.getByRole('button', { name: 'Confirm revoke' }).click();
  await dashPage.waitForSelector('text=REVOKE INCOMPLETE', { timeout: 30000 });
  await dashPage.waitForSelector('text=Retry revoke', { timeout: 30000 });
  const pending = (
    await pool.query('SELECT status, quota_released_at, code_ciphertext FROM transfers WHERE id=$1', [tid])
  ).rows[0];
  assert.deepEqual(pending, { status: 'REVOKED', quota_released_at: null, code_ciphertext: null });
  assert.equal(
    (await apiJson('POST', '/api/shares/redeem', null, { code }, { 'x-real-ip': '198.51.100.19' })).status,
    404
  );
  assert.equal((await fetch(dlUrl, { headers: { Range: 'bytes=0-0' } })).status, 206);
  console.log('PASS 6a: Dashboard displayed REVOKE INCOMPLETE + Retry revoke on 502');

  await dashPage.locator('button:visible', { hasText: 'Retry revoke' }).first().click();
  await dashPage.waitForSelector('text=REVOKED', { timeout: 30000 });

  await pool.query(
    `INSERT INTO transfers (user_id,idempotency_key,status,filename,declared_size,total_parts,
          file_last_modified,partial_hash,object_key,upload_expires_at,quota_released_at)
     SELECT $1,'test-page-'||n,'ABORTED','archive %_'||n,1,1,1,repeat('0',64),
            'transfers/'||$1||'/page-'||n,now(),now() FROM generate_series(1,26) n`,
    [userA.userId]
  );
  await dashPage.getByRole('searchbox').fill('%_');
  await dashPage.getByLabel('Filter by status').selectOption('ended');
  await dashPage.getByRole('button', { name: 'Load more' }).click();
  await dashPage.getByText('26 shown', { exact: true }).waitFor();
  const names = await dashPage.getByRole('heading', { level: 2 }).allTextContents();
  assert.equal(new Set(names.filter((name) => name.startsWith('archive'))).size, 26);
  await pool.query("DELETE FROM transfers WHERE user_id=$1 AND idempotency_key LIKE 'test-page-%'", [
    userA.userId,
  ]);
  console.log('PASS literal filename search and stable pagination with identical timestamps');
  assert.equal((await apiJson('GET', '/api/transfers/' + tid + '/code', userA.cookieHeader)).status, 410);
  await dashPage.getByRole('button', { name: 'Sign out' }).click();
  await dashPage.waitForURL(BASE_URL + '/');
  assert.equal((await apiJson('GET', '/api/transfers', userA.cookieHeader)).status, 401);
  console.log('PASS sign-out invalidates session');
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

  const uqAfterRevoke = (
    await pool.query('SELECT used_bytes, reserved_bytes FROM user_quotas WHERE user_id = $1', [userA.userId])
  ).rows[0];
  assert.equal(Number(uqAfterRevoke.used_bytes), 0);

  // Post-revoke: previously issued presigned GET URL must return 404!
  const dlAfterRevoke = await fetch(dlUrl);
  assert.equal(
    dlAfterRevoke.status,
    404,
    `Expected 404 on revoked presigned GET, got ${dlAfterRevoke.status}`
  );

  // Post-revoke: identical 404 response for revoked code vs bogus code!
  const revRedeem = await apiJson(
    'POST',
    '/api/shares/redeem',
    null,
    { code },
    { 'x-real-ip': '198.51.100.10' }
  );
  const bogRedeem = await apiJson(
    'POST',
    '/api/shares/redeem',
    null,
    { code: '00000-00000' },
    { 'x-real-ip': '198.51.100.11' }
  );
  assert.equal(revRedeem.status, 404);
  assert.equal(bogRedeem.status, 404);
  assert.equal(revRedeem.text, bogRedeem.text, 'Revoked and bogus codes must return byte-identical 404 JSON');
  console.log(
    'PASS 6b: Retry revoke deleted R2 object (old GET -> 404), wiped ciphertext, released quota, uniform 404'
  );

  // 7. Fix 9: Atomic rate limit check (10 fails -> 404, attempts 11-12 -> 429)
  const untilReset = 600000 - (Date.now() % 600000);
  if (untilReset < 20000) await new Promise((resolve) => setTimeout(resolve, untilReset + 100));
  const rlIp = '203.0.113.77';
  const rlStatuses = [];
  for (let i = 1; i <= 12; i++) {
    const r = await apiJson(
      'POST',
      '/api/shares/redeem',
      null,
      { code: '99999-99999' },
      { 'x-real-ip': rlIp }
    );
    rlStatuses.push(r.status);
    if (i >= 11) {
      assert.equal(r.json.error, 'RATE_LIMITED');
      assert.ok(r.headers.get('retry-after'), 'Expected Retry-After header on 429');
    }
  }
  assert.deepEqual(rlStatuses, [404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 429, 429]);
  console.log('PASS 7 (Fix 9): Atomic rate limit statuses:', rlStatuses);

  // 8. Daily cron GET /api/internal/cleanup (expired COMPLETED + expired COMPLETING + expired ABORTING, idempotent)
  const writeId = crypto.randomUUID();
  const expObjKey = `transfers/${userB.userId}/${crypto.randomUUID()}`;
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: expObjKey,
      Metadata: { 'write-id': writeId },
      Body: Buffer.alloc(1024, 7),
    })
  );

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
       code_ciphertext, code_iv, code_auth_tag, upload_expires_at, completed_at, expires_at, write_id
     ) VALUES (
       $1, $2, $3, 'COMPLETED', 'old-share.bin', 1024, 1,
       0, $4, $5, 1, $6,
       '\\x0102'::bytea, '\\x0102030405060708090a0b0c'::bytea, '\\x0102030405060708090a0b0c0d0e0f10'::bytea,
       now() - interval '2 hours', now() - interval '2 hours', now() - interval '5 minutes', $7
     )`,
    [
      expCompId,
      userB.userId,
      crypto.randomUUID(),
      'a'.repeat(64),
      expObjKey,
      crypto.randomBytes(32).toString('hex'),
      writeId,
    ]
  );
  await pool.query(
    `INSERT INTO transfers (
       id, user_id, idempotency_key, status, filename, declared_size, total_parts,
       file_last_modified, partial_hash, object_key, expiry_hours, upload_expires_at
     ) VALUES (
       $1, $2, $3, 'COMPLETING', 'stale-completing.bin', 2048, 1,
       0, $4, $5, 1, now() - interval '5 minutes'
     )`,
    [
      expIncompId,
      userB.userId,
      crypto.randomUUID(),
      'b'.repeat(64),
      `transfers/${userB.userId}/${expIncompId}`,
    ]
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

  const bQuotaAfter = (
    await pool.query(
      'SELECT used_bytes, reserved_bytes, active_uploads FROM user_quotas WHERE user_id = $1',
      [userB.userId]
    )
  ).rows[0];
  assert.equal(Number(bQuotaAfter.used_bytes), 0);
  assert.equal(Number(bQuotaAfter.reserved_bytes), 0);
  assert.equal(Number(bQuotaAfter.active_uploads), 0);

  const expCompRow = (
    await pool.query(
      'SELECT status, code_ciphertext, object_deleted_at, quota_released_at FROM transfers WHERE id = $1',
      [expCompId]
    )
  ).rows[0];
  assert.equal(expCompRow.status, 'EXPIRED');
  assert.equal(expCompRow.code_ciphertext, null);
  assert.ok(expCompRow.object_deleted_at !== null);
  assert.ok(expCompRow.quota_released_at !== null);
  console.log(
    'PASS 8 (Cron + Fix 4 + Fix 8): Cleanup reclaimed expired share & COMPLETING upload idempotently:',
    clean1.json
  );

  console.log('\n=== SHARING INTEGRATION & BROWSER SUITE: ALL 8 CHECKS PASSED ===');
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill('SIGTERM');
  await cleanupFixtures(pool, s3, createdUserIds);
  await dispose();
}
