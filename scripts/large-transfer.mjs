import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { openSync, closeSync, writeSync } from 'node:fs';
import path from 'node:path';

// Exercise the exact 500 MiB boundary without retaining a copy of the file in the test runner.
export async function largeTransfer(context, base, scratch) {
  const filename = path.join(scratch, 'BFB-500MiB.bin');
  const expected = createHash('sha256');
  const fd = openSync(filename, 'wx');
  const MiB = 1024 * 1024;
  try {
    for (let i = 0; i < 500; i++) {
      const chunk = randomBytes(MiB);
      expected.update(chunk);
      writeSync(fd, chunk);
    }
  } finally {
    closeSync(fd);
  }
  const sha = expected.digest('hex');
  const page = await context.newPage();
  await page.goto(base + '/upload', { waitUntil: 'networkidle' });
  const storage = /\.r2\.cloudflarestorage\.com\//;
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const number = (req) => Number(new URL(req.url()).searchParams.get('partNumber'));
  const block = async (route) => {
    if (route.request().method() === 'PUT' && number(route.request()) !== 1) {
      await barrier;
      return route.abort().catch(() => {});
    }
    return route.continue();
  };
  await page.route(storage, block);
  const first = page.waitForResponse((r) => r.request().method() === 'PUT' && r.ok(), { timeout: 120000 });
  await page.setInputFiles('input[type=file]', filename);
  await page.getByRole('button', { name: 'Start verified upload' }).click();
  await first;
  await page.reload({ waitUntil: 'domcontentloaded' });
  release();
  await page.unroute(storage, block);
  await page.getByText('1 / 63 parts uploaded', { exact: false }).first().waitFor({ timeout: 30000 });
  console.log('PASS real page reload recovered part 1 of 63');

  const tab2 = await context.newPage();
  await tab2.goto(base + '/upload', { waitUntil: 'networkidle' });
  const picker = 'section[aria-label="Incomplete uploads"] input[type=file]';
  const seen = [];
  page.on('request', (req) => {
    if (req.method() === 'PUT') {
      seen.push(number(req));
      if (seen.length % 12 === 0) console.log('Uploading part', seen.at(-1));
    }
  });
  const firstResume = page.waitForRequest((r) => r.method() === 'PUT', { timeout: 90000 });
  await page.locator(picker).first().setInputFiles(filename);
  await firstResume;
  let duplicate = 0;
  tab2.on('request', (req) => {
    if (req.method() === 'PUT' || req.url().endsWith('/parts/sign')) duplicate++;
  });
  await tab2.locator(picker).first().setInputFiles(filename);
  await tab2.getByText('Active in another tab', { exact: true }).waitFor();
  assert.equal(duplicate, 0);
  await tab2.close();
  console.log('PASS second real tab blocked during active upload');
  await page.getByText('Verified & Ready', { exact: true }).waitFor({ timeout: 900000 });
  assert.equal(seen.includes(1), false);
  assert.equal(new Set(seen).size, 62);
  assert.ok((await page.locator('body').innerText()).includes(sha));
  const code = (await page.locator('body').innerText()).match(
    /[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}/
  )[0];
  const redeem = await fetch(base + '/api/shares/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(redeem.status, 200);
  const { downloadUrl, transferId } = await redeem.json();
  const hasher = createHash('sha256');
  let bytes = 0;
  for (const range of ['bytes=0-2097151', 'bytes=2097152-']) {
    const res = await fetch(downloadUrl, { headers: { Range: range } });
    assert.equal(res.status, 206);
    for await (const chunk of res.body) {
      bytes += chunk.byteLength;
      hasher.update(chunk);
    }
  }
  assert.equal(bytes, 500 * MiB);
  assert.equal(hasher.digest('hex'), sha);
  const open = await fetch(downloadUrl);
  assert.equal(open.status, 200);
  const reader = open.body.getReader();
  await reader.read();
  const revoke = () => context.request.post(base + '/api/transfers/' + transferId + '/revoke');
  const results = await Promise.all([revoke(), revoke()]);
  assert.ok(results.every((res) => res.ok()));
  const denied = await fetch(downloadUrl, { headers: { Range: 'bytes=2097152-' } });
  assert.equal(denied.status, 404);
  await reader.cancel().catch(() => {});
  console.log(
    'PASS 524288000 bytes, 63 parts, two ranges, SHA-256, concurrent revokes during open stream and old URL blocked'
  );
  await page.close();
}
