export const MAX_FILE_BYTES = 524_288_000; // Exact 500 MiB
export const PART_SIZE_BYTES = 8_388_608; // Exact 8 MiB
export const MAX_PARTS = 63; // 62 * 8 MiB + 1 * 4 MiB

// Strict decimal bytes to preserve 2.0 GB buffer below R2's 10 GB-month free tier
export const GLOBAL_STORAGE_LIMIT_BYTES = 8_000_000_000;
export const USER_STORAGE_LIMIT_BYTES = 1_500_000_000;
export const USER_DAILY_LIMIT_BYTES = 3_000_000_000;
export const MAX_CONCURRENT_UPLOADS = 2;

// Fix 6: Sign 3 URLs at a time, 15-minute expiry, cap total_parts * 10 + 50
export const MAX_SIGN_BATCH_SIZE = 3;
export const PRESIGN_UPLOAD_EXPIRES_SECONDS = 900;
export function getPresignLimitForParts(totalParts: number): number {
  return totalParts * 10 + 50;
}

export function computeTotalParts(sizeBytes: number): number {
  return Math.ceil(sizeBytes / PART_SIZE_BYTES);
}

export function computeExpectedPartLength(
  declaredSize: number,
  totalParts: number,
  partNumber: number
): number {
  if (partNumber < totalParts) {
    return PART_SIZE_BYTES;
  }
  return declaredSize - (totalParts - 1) * PART_SIZE_BYTES;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_64_REGEX = /^[0-9a-f]{64}$/i;
const HEX_32_REGEX = /^[0-9a-f]{32}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && HEX_64_REGEX.test(value);
}

export function isValidMd5Hex(value: unknown): value is string {
  return typeof value === 'string' && HEX_32_REGEX.test(value);
}

/** One filename policy for display, resume, and both attachment header values. */
export function sanitizeFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const leaf = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  const name = leaf
    .replace(/[\uD800-\uDFFF]/gu, '_')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '')
    .replace(/["'<>:|?*]/g, '_')
    .trim().replace(/[. ]+$/, '');
  if (!name) return null;
  const encoder = new TextEncoder();
  const ext = name.match(/^.+(\.[^.]{1,20})$/u)?.[1] ?? '';
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
  const max = 255 - encoder.encode(ext).length - Number(reserved);
  let bytes = 0;
  let prefix = '';
  for (const ch of name.slice(0, name.length - ext.length)) {
    bytes += encoder.encode(ch).length;
    if (bytes > max) break;
    prefix += ch;
  }
  const safe = (prefix + ext).replace(/[. ]+$/, '');
  if (!safe) return null;
  return reserved ? '_' + safe : safe;
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Builds an RFC 6266 / RFC 5987 Content-Disposition attachment header.
 */
export function buildAttachmentHeader(filename: string): string {
  const safe = sanitizeFilename(filename) ?? 'download.bin';
  const asciiFallback = safe
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;%]/g, '_')
    .trim() || 'download.bin';
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

export interface StartUploadInput {
  idempotencyKey: string;
  filename: string;
  sizeBytes: number;
  lastModified: number;
  partialHash: string;
  sha256Hex?: string;
  expiryHours: 1 | 24;
}

export function validateStartUploadBody(body: Record<string, unknown> | null): {
  data?: StartUploadInput;
  error?: string;
} {
  if (!body) return { error: 'Request body must be a JSON object.' };
  const idempotencyKey = body.idempotencyKey;
  if (!isValidUuid(idempotencyKey)) {
    return { error: 'idempotencyKey must be a valid UUID.' };
  }
  const filename = sanitizeFilename(body.filename);
  if (!filename) {
    return { error: 'filename must be a non-empty valid filename (max 255 characters).' };
  }
  const sizeBytes = body.sizeBytes;
  if (
    typeof sizeBytes !== 'number' ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes < 1 ||
    sizeBytes > MAX_FILE_BYTES
  ) {
    return { error: `sizeBytes must be an integer between 1 and ${MAX_FILE_BYTES}.` };
  }
  const lastModified = body.lastModified;
  if (
    typeof lastModified !== 'number' ||
    !Number.isSafeInteger(lastModified) ||
    lastModified < 0
  ) {
    return { error: 'lastModified must be a non-negative timestamp in milliseconds.' };
  }
  const partialHash = body.partialHash;
  if (!isValidSha256Hex(partialHash)) {
    return { error: 'partialHash must be a 64-character hex SHA-256 string.' };
  }
  const sha256Hex = body.sha256Hex;
  if (sha256Hex !== undefined && !isValidSha256Hex(sha256Hex)) return { error: 'Invalid file SHA-256.' };
  const expiryHours = body.expiryHours;
  if (expiryHours !== 1 && expiryHours !== 24) {
    return { error: 'expiryHours must be 1 or 24.' };
  }
  return {
    data: {
      idempotencyKey: idempotencyKey.toLowerCase(),
      filename,
      sizeBytes,
      lastModified,
      partialHash: partialHash.toLowerCase(),
      sha256Hex: sha256Hex?.toLowerCase(),
      expiryHours,
    },
  };
}

export function validateSignPartsBody(
  body: Record<string, unknown> | null,
  totalParts: number
): { partNumbers?: number[]; error?: string } {
  if (!body || !Array.isArray(body.partNumbers)) {
    return { error: 'partNumbers must be an array.' };
  }
  if (body.partNumbers.length < 1 || body.partNumbers.length > MAX_SIGN_BATCH_SIZE) {
    return { error: `partNumbers must contain between 1 and ${MAX_SIGN_BATCH_SIZE} part numbers.` };
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (const raw of body.partNumbers) {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > totalParts) {
      return { error: `Each partNumber must be an integer between 1 and ${totalParts}.` };
    }
    if (seen.has(raw)) {
      return { error: 'partNumbers must be unique.' };
    }
    seen.add(raw);
    out.push(raw);
  }
  return { partNumbers: out };
}

export interface ClientPartInput {
  partNumber: number;
  md5Hex: string;
}

export function validateCompleteBody(
  body: Record<string, unknown> | null,
  totalParts: number
): { sha256Hex?: string; parts?: ClientPartInput[]; error?: string } {
  if (!body) return { error: 'Request body must be a JSON object.' };
  if (!isValidSha256Hex(body.sha256Hex)) {
    return { error: 'sha256Hex must be a 64-character hex SHA-256 string.' };
  }
  if (!Array.isArray(body.parts) || body.parts.length !== totalParts) {
    return { error: `parts must contain exactly ${totalParts} entries.` };
  }
  const seen = new Set<number>();
  const parts: ClientPartInput[] = [];
  for (const entry of body.parts) {
    if (!entry || typeof entry !== 'object') {
      return { error: 'Each part entry must be an object with partNumber and md5Hex.' };
    }
    const { partNumber, md5Hex } = entry as Record<string, unknown>;
    if (
      typeof partNumber !== 'number' ||
      !Number.isInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > totalParts
    ) {
      return { error: `Invalid partNumber: must be integer 1..${totalParts}.` };
    }
    if (seen.has(partNumber)) {
      return { error: `Duplicate partNumber: ${partNumber}.` };
    }
    if (!isValidMd5Hex(md5Hex)) {
      return { error: `Part ${partNumber} md5Hex must be a 32-character hex string.` };
    }
    seen.add(partNumber);
    parts.push({ partNumber, md5Hex: md5Hex.toLowerCase() });
  }
  parts.sort((a, b) => a.partNumber - b.partNumber);
  return { sha256Hex: body.sha256Hex.toLowerCase(), parts };
}
