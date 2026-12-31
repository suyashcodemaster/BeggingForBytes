import crypto from 'node:crypto';

export const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // 32 chars (5 bits/char)
const NORMALIZED_CODE_REGEX = /^[0-9A-HJKMNP-TV-Z]{10}$/;

function requireHexSecret(envName: string, expectedBytes: number): Buffer {
  const raw = process.env[envName];
  if (!raw) {
    throw new Error(`Missing required secret environment variable: ${envName}`);
  }
  const buf = Buffer.from(raw, 'hex');
  if (raw.length !== 2 * expectedBytes || buf.length !== expectedBytes) {
    throw new Error(`${envName} must be a ${expectedBytes * 2}-character hex string (${expectedBytes} bytes).`);
  }
  return buf;
}

/**
 * Generates a cryptographically uniform 10-character Crockford Base32 sharing code
 * (50 bits of entropy) formatted as `XXXXX-XXXXX`.
 */
export function generateShareCode(): { formatted: string; normalized: string } {
  const bytes = crypto.randomBytes(10);
  let normalized = '';
  for (let i = 0; i < 10; i++) {
    // 256 is an exact multiple of 32 (8 * 32), so `byte & 31` has zero modulo bias.
    normalized += CROCKFORD_ALPHABET[bytes[i] & 31];
  }
  return {
    normalized,
    formatted: `${normalized.slice(0, 5)}-${normalized.slice(5)}`,
  };
}

/**
 * Normalizes user-entered Crockford Base32 code: uppercase, strips whitespace/hyphens,
 * maps I/L -> 1 and O -> 0. Returns null if not exactly 10 valid characters.
 */
export function normalizeShareCode(input: string): string | null {
  if (typeof input !== 'string') return null;
  const cleaned = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
  if (!NORMALIZED_CODE_REGEX.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function formatShareCode(normalized: string): string {
  if (normalized.length !== 10) return normalized;
  return `${normalized.slice(0, 5)}-${normalized.slice(5)}`;
}

export function computeCodeHmac(normalizedCode: string): string {
  const key = requireHexSecret('CODE_HMAC_SECRET', 32);
  return crypto.createHmac('sha256', key).update(normalizedCode, 'utf8').digest('hex');
}

export interface EncryptedCode {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
}

export function encryptShareCode(normalizedCode: string, transferId: string): EncryptedCode {
  const key = requireHexSecret('CODE_ENC_KEY', 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(transferId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(normalizedCode, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { ciphertext, iv, authTag };
}

export function decryptShareCode(encrypted: EncryptedCode, transferId: string): string {
  const key = requireHexSecret('CODE_ENC_KEY', 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, encrypted.iv);
  decipher.setAAD(Buffer.from(transferId, 'utf8'));
  decipher.setAuthTag(encrypted.authTag);
  const plain = Buffer.concat([decipher.update(encrypted.ciphertext), decipher.final()]);
  return plain.toString('utf8');
}

export function computeCompositeEtag(sortedPartMd5Hexes: string[]): string {
  const concat = Buffer.concat(sortedPartMd5Hexes.map((hex) => Buffer.from(hex.toLowerCase(), 'hex')));
  const digest = crypto.createHash('md5').update(concat).digest('hex');
  return `${digest}-${sortedPartMd5Hexes.length}`;
}

export function stripQuotes(etag: string | null | undefined): string {
  return (etag ?? '').trim().replace(/^"|"$/g, '').toLowerCase();
}

export function hashClientIp(ip: string): string {
  const key = requireHexSecret('RATE_LIMIT_SECRET', 32);
  return crypto.createHmac('sha256', key).update(ip || 'unknown', 'utf8').digest('hex').slice(0, 32);
}

export function constantTimeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
