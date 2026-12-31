import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  MAX_FILE_BYTES,
  PART_SIZE_BYTES,
  buildAttachmentHeader,
  sanitizeFilename,
  validateStartUploadBody,
  validateSignPartsBody,
  validateCompleteBody,
  computeExpectedPartLength,
  computeTotalParts,
  getPresignLimitForParts,
} from '../src/lib/validation.ts';
import {
  generateShareCode,
  normalizeShareCode,
  encryptShareCode,
  decryptShareCode,
  computeCodeHmac,
} from '../src/lib/crypto.ts';

test('attachment policy handles paths, controls, reserved names, Unicode and byte limits', () => {
  assert.equal(sanitizeFilename('../dir\\aux.txt'), '_aux.txt');
  assert.equal(sanitizeFilename('hello\u202egnp.exe'), 'hellognp.exe');
  assert.equal(sanitizeFilename('..'), null);
  assert.equal(sanitizeFilename('\u0000'), null);
  for (const raw of [
    '\ud800.txt',
    '🍉'.repeat(190) + '.png',
    'space; "x"\r\nX: header.txt',
    "a%'💡(カ).pdf",
  ]) {
    const name = sanitizeFilename(raw);
    const header = buildAttachmentHeader(raw);
    assert.ok(Buffer.byteLength(name) <= 255);
    assert.equal(sanitizeFilename(name), name);
    assert.doesNotMatch(header, /[^\x20-\x7e]/);
    assert.match(header, /^attachment; filename="[^"\\;]*"; filename\*=UTF-8''/);
    assert.equal(decodeURIComponent(header.split("''").pop()), name);
  }
});

test('500 MiB is 62 full parts plus 4 MiB, with a cap of 680 URLs', () => {
  assert.equal(computeTotalParts(MAX_FILE_BYTES), 63);
  assert.equal(computeExpectedPartLength(MAX_FILE_BYTES, 63, 63), 4194304);
  assert.equal(PART_SIZE_BYTES * 62 + 4194304, MAX_FILE_BYTES);
  assert.equal(getPresignLimitForParts(63), 680);
  for (const partNumbers of [[0], [-1], [64], [1, 2, 3, 4], [1, 1], [], [0.1]]) {
    assert.ok(validateSignPartsBody({ partNumbers }, 63).error);
  }
  assert.deepEqual(validateSignPartsBody({ partNumbers: [61, 62, 63] }, 63).partNumbers, [61, 62, 63]);
});

test('reject invalid sizes, timestamps, duplicate part numbers and malformed checksums', () => {
  const valid = {
    filename: 'ok',
    idempotencyKey: randomUUID(),
    lastModified: 0,
    sizeBytes: MAX_FILE_BYTES,
    partialHash: 'a'.repeat(64),
    expiryHours: 1,
  };
  assert.ok(validateStartUploadBody(valid).data);
  for (const bad of [
    { sizeBytes: 0 },
    { sizeBytes: 524288001 },
    { sizeBytes: 1.2 },
    { expiryHours: 2 },
    { lastModified: 1e22 },
    { sha256Hex: 'x' },
    { partialHash: 0 },
    { filename: '..' },
  ]) {
    assert.ok(validateStartUploadBody({ ...valid, ...bad }).error);
  }
  const part = { partNumber: 1, md5Hex: 'b'.repeat(32) };
  assert.ok(validateCompleteBody({ sha256Hex: valid.partialHash, parts: [part, part] }, 2).error);
  assert.ok(validateCompleteBody({ sha256Hex: 'z'.repeat(64), parts: [part] }, 1).error);
});

test('codes normalize, recover only for their transfer and use keyed lookup', () => {
  process.env.CODE_ENC_KEY = randomBytes(32).toString('hex');
  process.env.CODE_HMAC_SECRET = randomBytes(32).toString('hex');
  const code = generateShareCode();
  assert.equal(normalizeShareCode(code.formatted.toLowerCase()), code.normalized);
  assert.equal(normalizeShareCode(' OlI23-45678 '), '0112345678');
  assert.equal(normalizeShareCode('12345-6789U'), null);
  const encrypted = encryptShareCode(code.normalized, 'first');
  assert.equal(decryptShareCode(encrypted, 'first'), code.normalized);
  assert.throws(() => decryptShareCode(encrypted, 'other'));
  assert.equal(computeCodeHmac(code.normalized).length, 64);
});
