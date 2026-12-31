import crypto from 'node:crypto';
import { makeSignature } from 'better-auth/crypto';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import {
  S3Client,
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  ListMultipartUploadsCommand,
} from '@aws-sdk/client-s3';

process.loadEnvFile('.env.local');

// Deliberately exclude public. A failed search_path must never fall back to the app tables.
export async function isolatedDatabase() {
  const url = new URL(process.env.DATABASE_URL);
  if (url.searchParams.get('sslmode') === 'require') url.searchParams.set('sslmode', 'verify-full');
  url.hostname = url.hostname.replace('-pooler.', '.');
  const schema = 'bfb_test_' + randomUUID().replaceAll('-', '');
  url.searchParams.set('options', '-csearch_path=' + schema);
  process.env.DATABASE_URL = url.href;
  const pool = new Pool({ connectionString: url.href, max: 4 });
  assert.equal((await pool.query('SHOW search_path')).rows[0].search_path, schema);
  await pool.query('CREATE SCHEMA ' + schema);
  await pool.query(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  return {
    pool,
    async dispose() {
      await pool.query('DROP SCHEMA ' + schema + ' CASCADE');
      await pool.end();
    },
  };
}

export async function cleanupFixtures(pool, s3, userIds) {
  const bucket = process.env.R2_BUCKET_NAME;
  for (const userId of userIds) {
    assert.match(userId, /^(?:test_|prodv_)[A-Za-z0-9_]+$/);
    const prefix = 'transfers/' + userId + '/';
    const { rows } = await pool.query('SELECT object_key FROM transfers WHERE user_id = $1', [userId]);
    const open = await s3.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: prefix }));
    for (const upload of open.Uploads ?? []) {
      assert.ok(upload.Key.startsWith(prefix));
      await s3.send(
        new AbortMultipartUploadCommand({ Bucket: bucket, Key: upload.Key, UploadId: upload.UploadId })
      );
    }
    for (const { object_key: key } of rows) {
      assert.ok(key.startsWith(prefix));
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    }
  }
}

export const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

export async function waitForServer(url, server, timeoutMs = 25_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (server.exitCode !== null) throw new Error('Local server failed to start. Check the test port.');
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

export async function requestJson(BASE_URL, method, pathname, cookie, body, extraHeaders = {}) {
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

export async function testUser(pool, label, live = false) {
  const userId = `${live ? 'prodv' : 'test'}_${label}_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const sessionId = `sess_${crypto.randomUUID().replace(/-/g, '')}`;
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + 3600_000);
  await pool.query(`INSERT INTO "user" ("id", "name", "email", "emailVerified") VALUES ($1, $2, $3, true)`, [
    userId,
    `BFB test ${label}`,
    `${userId}@example.test`,
  ]);
  await pool.query(`INSERT INTO "session" ("id", "expiresAt", "token", "userId") VALUES ($1, $2, $3, $4)`, [
    sessionId,
    expiresAt,
    rawToken,
    userId,
  ]);
  const sig = await makeSignature(rawToken, process.env.BETTER_AUTH_SECRET);
  const signedVal = encodeURIComponent(`${rawToken}.${sig}`);
  const cookieName = (live ? '__Secure-' : '') + 'better-auth.session_token';
  const cookieHeader = cookieName + '=' + signedVal;
  return { userId, cookieName, cookieValue: signedVal, cookieHeader };
}
