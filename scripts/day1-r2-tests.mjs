import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnvFile(path.resolve(process.cwd(), '.env.local'));

const required = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'];
for (const key of required) {
  if (!process.env[key]) {
    throw new Error(`Missing required env var: ${key}`);
  }
}

const BUCKET = process.env.R2_BUCKET_NAME;
const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
  // Fix 1: Prevent AWS SDK v3 default CRC32 checksum headers / validation issues with R2
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

const MIB = 1024 * 1024;
const stripQuotes = (s) => (s ?? '').replace(/^"|"$/g, '');
const md5Buf = (buf) => crypto.createHash('md5').update(buf).digest();
const md5Hex = (buf) => crypto.createHash('md5').update(buf).digest('hex');

function sendHttp11Put(urlStr, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'PUT',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            protocol: 'HTTP/1.1',
            status: res.statusCode,
            etag: res.headers.etag ?? null,
            body: Buffer.concat(chunks).toString('utf8').slice(0, 400),
          });
        });
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function sendHttp11ChunkedPut(urlStr, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'PUT',
        headers: {
          ...extraHeaders,
          'Transfer-Encoding': 'chunked',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            protocol: 'HTTP/1.1-chunked',
            status: res.statusCode,
            etag: res.headers.etag ?? null,
            body: Buffer.concat(chunks).toString('utf8').slice(0, 400),
          });
        });
      }
    );
    req.on('error', reject);
    const half = Math.floor(body.length / 2);
    req.write(body.subarray(0, half));
    req.write(body.subarray(half));
    req.end();
  });
}

function sendHttp2Put(urlStr, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const client = http2.connect(u.origin);
    client.on('error', reject);
    const req = client.request({
      ':method': 'PUT',
      ':path': u.pathname + u.search,
      ...headers,
    });
    let responseHeaders = {};
    const chunks = [];
    req.on('response', (hdrs) => {
      responseHeaders = hdrs;
    });
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      client.close();
      resolve({
        protocol: 'HTTP/2',
        status: responseHeaders[':status'],
        etag: responseHeaders.etag ?? null,
        body: Buffer.concat(chunks).toString('utf8').slice(0, 400),
      });
    });
    req.on('error', (err) => {
      client.close();
      reject(err);
    });
    req.end(body);
  });
}

async function checkAlpn(hostname) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host: hostname, port: 443, servername: hostname, ALPNProtocols: ['h2', 'http/1.1'] },
      () => {
        const proto = socket.alpnProtocol || 'unknown';
        socket.end();
        resolve(proto);
      }
    );
    socket.on('error', reject);
  });
}

async function runTest1() {
  console.log('\n=== DAY 1 TEST 1: R2 Pre-Commit Enforcement of Signed Content-Length ===');
  const host = `${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const alpn = await checkAlpn(host);
  console.log('ALPN negotiated protocol:', alpn);

  const key = `day1-tests/test1-${crypto.randomUUID()}`;
  const part5m = crypto.randomBytes(5 * MIB);
  const part6m = crypto.randomBytes(6 * MIB);

  const created = await s3.send(
    new CreateMultipartUploadCommand({
      Bucket: BUCKET,
      Key: key,
      ContentType: 'application/octet-stream',
    })
  );
  const uploadId = created.UploadId;
  if (!uploadId) throw new Error('CreateMultipartUpload did not return UploadId');

  try {
    const presignedUrl = await getSignedUrl(
      s3,
      new UploadPartCommand({
        Bucket: BUCKET,
        Key: key,
        UploadId: uploadId,
        PartNumber: 1,
        ContentLength: part5m.length,
      }),
      {
        expiresIn: 900,
        signableHeaders: new Set(['content-length']),
      }
    );

    const parsed = new URL(presignedUrl);
    console.log('Signed headers:', parsed.searchParams.get('X-Amz-SignedHeaders'));

    const r1 = await sendHttp11Put(presignedUrl, part6m, {
      'Content-Length': String(part6m.length),
      'Content-Type': 'application/octet-stream',
    });
    console.log('Call 1 (HTTP/1.1 oversized 6 MiB, header 6 MiB):', r1);

    let r2;
    try {
      r2 = await sendHttp2Put(presignedUrl, part6m, {
        'content-length': String(part6m.length),
        'content-type': 'application/octet-stream',
      });
    } catch (err) {
      r2 = { protocol: 'HTTP/2', error: err.message };
    }
    console.log('Call 2 (HTTP/2 oversized 6 MiB, header 6 MiB):', r2);

    const r3 = await sendHttp11ChunkedPut(presignedUrl, part6m, {
      'Content-Type': 'application/octet-stream',
    });
    console.log('Call 3 (HTTP/1.1 chunked 6 MiB, no Content-Length):', r3);

    // Control call: exact 5 MiB must succeed with HTTP 200 and expose ETag over CORS
    const rControl = await sendHttp11Put(presignedUrl, part5m, {
      'Content-Length': String(part5m.length),
      'Content-Type': 'application/octet-stream',
      Origin: 'http://localhost:3000',
    });
    const rControlDetails = {
      status: rControl.status,
      etagMatchesMd5: stripQuotes(rControl.etag).toLowerCase() === md5Hex(part5m),
    };
    const rCorsPut = await fetch(presignedUrl, {
      method: 'PUT',
      headers: {
        Origin: 'http://localhost:3000',
        'Content-Type': 'application/octet-stream',
      },
      body: part5m,
    });
    console.log('Control (HTTP/1.1 exact 5 MiB + CORS Origin):', {
      ...rControlDetails,
      allowOrigin: rCorsPut.headers.get('access-control-allow-origin'),
      exposeHeaders: rCorsPut.headers.get('access-control-expose-headers'),
    });

    // Check ListParts — must be only 1 part (the valid 5 MiB control) OR check before control!
    // Re-check with fresh upload for pure 0-parts assertion:
    const listedAfterBad = await s3.send(
      new ListPartsCommand({ Bucket: BUCKET, Key: key, UploadId: uploadId })
    );
    const badParts = (listedAfterBad.Parts ?? []).filter((p) => p.Size !== part5m.length);
    console.log('Committed parts count (expect 1 valid control part, 0 oversized):', {
      total: (listedAfterBad.Parts ?? []).length,
      oversizedCount: badParts.length,
    });

    // Also test a pure rejected upload (0 committed parts)
    const key2 = `day1-tests/test1-zero-${crypto.randomUUID()}`;
    const c2 = await s3.send(
      new CreateMultipartUploadCommand({
        Bucket: BUCKET,
        Key: key2,
        ContentType: 'application/octet-stream',
      })
    );
    try {
      const url2 = await getSignedUrl(
        s3,
        new UploadPartCommand({
          Bucket: BUCKET,
          Key: key2,
          UploadId: c2.UploadId,
          PartNumber: 1,
          ContentLength: part5m.length,
        }),
        { expiresIn: 900, signableHeaders: new Set(['content-length']) }
      );
      await sendHttp11Put(url2, part6m, { 'Content-Length': String(part6m.length) });
      await sendHttp2Put(url2, part6m, { 'content-length': String(part6m.length) }).catch(() => {});
      await sendHttp11ChunkedPut(url2, part6m);
      const l2 = await s3.send(
        new ListPartsCommand({ Bucket: BUCKET, Key: key2, UploadId: c2.UploadId })
      );
      const zeroCount = (l2.Parts ?? []).length;
      console.log('Pure oversized-only upload committed parts:', zeroCount);

      const rejected = (s) => [400, 403, 411].includes(s);
      const h2RejectedOrUnsupported =
        alpn !== 'h2' ? Boolean(r2.error) : rejected(r2.status);
      const exposeOk = (rCorsPut.headers.get('access-control-expose-headers') ?? '')
        .toLowerCase()
        .includes('etag');
      const pass =
        rejected(r1.status) &&
        h2RejectedOrUnsupported &&
        rejected(r3.status) &&
        rControl.status === 200 &&
        rControlDetails.etagMatchesMd5 &&
        exposeOk &&
        zeroCount === 0;
      console.log('TEST 1 RESULT:', pass ? 'PASS' : 'FAIL', {
        alpn,
        http11OversizedRejected: rejected(r1.status),
        http2Result: alpn !== 'h2' ? 'h2 not offered by R2 ALPN (ERR_HTTP2_ERROR)' : r2.status,
        chunkedRejected: rejected(r3.status),
        corsExposeEtag: exposeOk,
        zeroCommittedParts: zeroCount === 0,
      });
      return pass;
    } finally {
      await s3.send(
        new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: key2, UploadId: c2.UploadId })
      );
    }
  } finally {
    await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: key, UploadId: uploadId }));
  }
}

async function runTest3() {
  console.log('\n=== DAY 1 TEST 3: ListParts ETags, Composite ETag, IfNoneMatch, Unequal Parts (10048) ===');
  const keyA = `day1-tests/test3a-${crypto.randomUUID()}`;
  const writeId = crypto.randomUUID();
  const part1 = crypto.randomBytes(8 * MIB);
  const part2 = crypto.randomBytes(4 * MIB);

  const createdA = await s3.send(
    new CreateMultipartUploadCommand({
      Bucket: BUCKET,
      Key: keyA,
      ContentType: 'application/octet-stream',
      ContentDisposition: 'attachment; filename="test-file.bin"; filename*=UTF-8\'\'test-file.bin',
      CacheControl: 'private, no-store',
      Metadata: { 'write-id': writeId },
    })
  );
  const uploadIdA = createdA.UploadId;

  let passA = false;
  let objectCreated = false;
  try {
    const up1 = await s3.send(
      new UploadPartCommand({
        Bucket: BUCKET,
        Key: keyA,
        UploadId: uploadIdA,
        PartNumber: 1,
        Body: part1,
        ContentLength: part1.length,
      })
    );
    const up2 = await s3.send(
      new UploadPartCommand({
        Bucket: BUCKET,
        Key: keyA,
        UploadId: uploadIdA,
        PartNumber: 2,
        Body: part2,
        ContentLength: part2.length,
      })
    );

    const listed = await s3.send(
      new ListPartsCommand({ Bucket: BUCKET, Key: keyA, UploadId: uploadIdA })
    );
    const p1 = listed.Parts?.find((p) => p.PartNumber === 1);
    const p2 = listed.Parts?.find((p) => p.PartNumber === 2);
    const md5_1 = md5Hex(part1);
    const md5_2 = md5Hex(part2);

    const etag1Match = stripQuotes(p1?.ETag).toLowerCase() === md5_1 && stripQuotes(up1.ETag).toLowerCase() === md5_1;
    const etag2Match = stripQuotes(p2?.ETag).toLowerCase() === md5_2 && stripQuotes(up2.ETag).toLowerCase() === md5_2;
    console.log('Part A ListParts ETags match local MD5:', {
      part1: etag1Match,
      part2: etag2Match,
      part1Size: p1?.Size,
      part2Size: p2?.Size,
    });

    const expectedComposite = `${md5Hex(Buffer.concat([md5Buf(part1), md5Buf(part2)]))}-2`;
    const completed = await s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: BUCKET,
        Key: keyA,
        UploadId: uploadIdA,
        IfNoneMatch: '*',
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: `"${md5_1}"` },
            { PartNumber: 2, ETag: `"${md5_2}"` },
          ],
        },
      })
    );
    objectCreated = true;

    const actualComposite = stripQuotes(completed.ETag).toLowerCase();
    const compositeMatch = actualComposite === expectedComposite;
    console.log('Part A Composite ETag match:', { expectedComposite, actualComposite, compositeMatch });

    // Verify retry ListParts returns NoSuchUpload AND HeadObject verifies write-id, size, composite ETag
    let retryListPartsCode = null;
    try {
      await s3.send(new ListPartsCommand({ Bucket: BUCKET, Key: keyA, UploadId: uploadIdA }));
    } catch (err) {
      retryListPartsCode = err.name || err.Code || String(err.$metadata?.httpStatusCode);
    }
    const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: keyA }));
    const headVerified =
      head.Metadata?.['write-id'] === writeId &&
      head.ContentLength === part1.length + part2.length &&
      stripQuotes(head.ETag).toLowerCase() === expectedComposite;
    console.log('Fix 2 check (NoSuchUpload + HeadObject metadata):', {
      retryListPartsCode,
      headVerified,
      contentDisposition: head.ContentDisposition,
      contentType: head.ContentType,
      cacheControl: head.CacheControl,
    });

    // Check presigned GET response headers (Fallback 2)
    const dlUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: BUCKET, Key: keyA }),
      { expiresIn: 300 }
    );
    const dlRes = await fetch(dlUrl, { headers: { Range: 'bytes=0-1023' } });
    await dlRes.arrayBuffer();
    console.log('Fallback 2 presigned GET Range check:', {
      status: dlRes.status,
      contentRange: dlRes.headers.get('content-range'),
      contentDisposition: dlRes.headers.get('content-disposition'),
      contentType: dlRes.headers.get('content-type'),
      cacheControl: dlRes.headers.get('cache-control'),
      xContentTypeOptions: dlRes.headers.get('x-content-type-options'),
      csp: dlRes.headers.get('content-security-policy'),
    });

    // Verify CORS preflight for PUT from http://localhost:3000
    const corsRes = await fetch(
      `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${BUCKET}/${keyA}`,
      {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:3000',
          'Access-Control-Request-Method': 'PUT',
          'Access-Control-Request-Headers': 'content-type',
        },
      }
    );
    console.log('CORS preflight check (localhost:3000 PUT):', {
      status: corsRes.status,
      allowOrigin: corsRes.headers.get('access-control-allow-origin'),
      allowMethods: corsRes.headers.get('access-control-allow-methods'),
      allowHeaders: corsRes.headers.get('access-control-allow-headers'),
      exposeHeaders: corsRes.headers.get('access-control-expose-headers'),
    });

    passA = etag1Match && etag2Match && compositeMatch && headVerified && dlRes.status === 206;
  } finally {
    if (objectCreated) {
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: keyA }));
    } else {
      await s3.send(
        new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: keyA, UploadId: uploadIdA })
      ).catch(() => {});
    }
  }

  // Part B: Unequal non-trailing parts (5 MiB, 6 MiB, 1 MiB) -> expect HTTP 400 (Error 10048)
  const keyB = `day1-tests/test3b-${crypto.randomUUID()}`;
  const b1 = crypto.randomBytes(5 * MIB);
  const b2 = crypto.randomBytes(6 * MIB);
  const b3 = crypto.randomBytes(1 * MIB);

  const createdB = await s3.send(
    new CreateMultipartUploadCommand({
      Bucket: BUCKET,
      Key: keyB,
      ContentType: 'application/octet-stream',
    })
  );
  let passB = false;
  try {
    const u1 = await s3.send(
      new UploadPartCommand({ Bucket: BUCKET, Key: keyB, UploadId: createdB.UploadId, PartNumber: 1, Body: b1, ContentLength: b1.length })
    );
    const u2 = await s3.send(
      new UploadPartCommand({ Bucket: BUCKET, Key: keyB, UploadId: createdB.UploadId, PartNumber: 2, Body: b2, ContentLength: b2.length })
    );
    const u3 = await s3.send(
      new UploadPartCommand({ Bucket: BUCKET, Key: keyB, UploadId: createdB.UploadId, PartNumber: 3, Body: b3, ContentLength: b3.length })
    );

    try {
      await s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: BUCKET,
          Key: keyB,
          UploadId: createdB.UploadId,
          MultipartUpload: {
            Parts: [
              { PartNumber: 1, ETag: u1.ETag },
              { PartNumber: 2, ETag: u2.ETag },
              { PartNumber: 3, ETag: u3.ETag },
            ],
          },
        })
      );
      console.log('Part B unexpected success!');
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: keyB })).catch(() => {});
    } catch (err) {
      const status = err.$metadata?.httpStatusCode;
      console.log('Part B unequal parts rejected as expected:', {
        httpStatus: status,
        name: err.name,
        code: err.Code,
        message: err.message,
      });
      passB = status === 400;
    }
  } finally {
    await s3.send(
      new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: keyB, UploadId: createdB.UploadId })
    ).catch(() => {});
  }

  console.log('TEST 3 RESULT:', passA && passB ? 'PASS' : 'FAIL');
  return passA && passB;
}

const ok1 = await runTest1();
const ok3 = await runTest3();
console.log('\n=== SUMMARY ===', { test1: ok1 ? 'PASS' : 'FAIL', test3: ok3 ? 'PASS' : 'FAIL' });
process.exit(ok1 && ok3 ? 0 : 1);
