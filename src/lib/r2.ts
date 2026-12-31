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
import { buildAttachmentHeader, PRESIGN_UPLOAD_EXPIRES_SECONDS } from './validation';

declare global {
  var __bfbR2Client: S3Client | undefined;
}

export function getR2BucketName(): string {
  const bucket = process.env.R2_BUCKET_NAME;
  if (!bucket) throw new Error('R2_BUCKET_NAME environment variable is not configured.');
  return bucket;
}

export function getR2Client(): S3Client {
  if (globalThis.__bfbR2Client) return globalThis.__bfbR2Client;

  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;

  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error('R2 credentials (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY) are not configured.');
  }

  const client = new S3Client({
    region: 'auto',
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 5_000, requestTimeout: 12_000, throwOnRequestTimeout: true },
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    // Fix 1: Required for Cloudflare R2 compatibility with AWS SDK v3.729+
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });

  globalThis.__bfbR2Client = client;
  return client;
}

export function isR2ErrorCode(err: unknown, codes: string[]): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  const name = e.name ?? '';
  const code = e.Code ?? '';
  return codes.includes(name) || codes.includes(code);
}

export function getR2HttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  return (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
}

export async function createR2MultipartUpload(params: {
  objectKey: string;
  filename: string;
  writeId: string;
}): Promise<string> {
  const res = await getR2Client().send(
    new CreateMultipartUploadCommand({
      Bucket: getR2BucketName(),
      Key: params.objectKey,
      ContentType: 'application/octet-stream',
      ContentDisposition: buildAttachmentHeader(params.filename),
      CacheControl: 'private, no-store',
      Metadata: { 'write-id': params.writeId },
    })
  );
  if (!res.UploadId) {
    throw new Error('R2 CreateMultipartUpload did not return an UploadId.');
  }
  return res.UploadId;
}

export interface R2ListedPart {
  partNumber: number;
  etag: string;
  size: number;
}

export async function listAllR2Parts(objectKey: string, uploadId: string): Promise<R2ListedPart[]> {
  const client = getR2Client();
  const bucket = getR2BucketName();
  const parts: R2ListedPart[] = [];
  let marker: string | undefined;

  for (let page = 0; page < 10; page++) {
    const res = await client.send(
      new ListPartsCommand({
        Bucket: bucket,
        Key: objectKey,
        UploadId: uploadId,
        PartNumberMarker: marker,
        MaxParts: 1000,
      })
    );
    for (const p of res.Parts ?? []) {
      if (p.PartNumber != null && p.ETag != null && p.Size != null) {
        parts.push({
          partNumber: p.PartNumber,
          etag: p.ETag.replace(/^"|"$/g, '').toLowerCase(),
          size: p.Size,
        });
      }
    }
    if (!res.IsTruncated) break;
    marker = res.NextPartNumberMarker;
    if (!marker) break;
  }

  parts.sort((a, b) => a.partNumber - b.partNumber);
  return parts;
}

export async function presignR2UploadPart(params: {
  objectKey: string;
  uploadId: string;
  partNumber: number;
  contentLength: number;
}): Promise<{ url: string; expiresAt: string }> {
  const expiresIn = PRESIGN_UPLOAD_EXPIRES_SECONDS; // Fix 6: 15 minutes
  const url = await getSignedUrl(
    getR2Client(),
    new UploadPartCommand({
      Bucket: getR2BucketName(),
      Key: params.objectKey,
      UploadId: params.uploadId,
      PartNumber: params.partNumber,
      ContentLength: params.contentLength,
    }),
    {
      expiresIn,
      signableHeaders: new Set(['content-length']),
    }
  );
  return {
    url,
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

export async function completeR2MultipartUpload(params: {
  objectKey: string;
  uploadId: string;
  parts: Array<{ partNumber: number; md5Hex: string }>;
}): Promise<string> {
  const res = await getR2Client().send(
    new CompleteMultipartUploadCommand({
      Bucket: getR2BucketName(),
      Key: params.objectKey,
      UploadId: params.uploadId,
      IfNoneMatch: '*',
      MultipartUpload: {
        Parts: params.parts.map((p) => ({
          PartNumber: p.partNumber,
          ETag: `"${p.md5Hex.toLowerCase()}"`,
        })),
      },
    })
  );
  return (res.ETag ?? '').replace(/^"|"$/g, '').toLowerCase();
}

export async function abortR2MultipartUpload(objectKey: string, uploadId: string): Promise<void> {
  try {
    await getR2Client().send(
      new AbortMultipartUploadCommand({
        Bucket: getR2BucketName(),
        Key: objectKey,
        UploadId: uploadId,
      })
    );
  } catch (err) {
    if (isR2ErrorCode(err, ['NoSuchUpload', 'NotFound']) || getR2HttpStatus(err) === 404) {
      return; // Already aborted/completed
    }
    throw err;
  }
}

export async function deleteR2Object(objectKey: string): Promise<void> {
  await getR2Client().send(
    new DeleteObjectCommand({
      Bucket: getR2BucketName(),
      Key: objectKey,
    })
  );
}

export interface R2HeadResult {
  exists: boolean;
  contentLength?: number;
  etag?: string;
  writeId?: string;
}

export async function headR2Object(objectKey: string): Promise<R2HeadResult> {
  try {
    const res = await getR2Client().send(
      new HeadObjectCommand({
        Bucket: getR2BucketName(),
        Key: objectKey,
      })
    );
    return {
      exists: true,
      contentLength: res.ContentLength,
      etag: (res.ETag ?? '').replace(/^"|"$/g, '').toLowerCase(),
      writeId: res.Metadata?.['write-id'],
    };
  } catch (err) {
    if (isR2ErrorCode(err, ['NotFound', 'NoSuchKey']) || getR2HttpStatus(err) === 404) {
      return { exists: false };
    }
    throw err;
  }
}

/**
 * Fallback 2: presigned R2 GetObject URL lasting until the share expires.
 */
export async function presignR2GetObject(params: {
  objectKey: string;
  expiresAtMs: number;
}): Promise<string> {
  const remainingSec = Math.floor((params.expiresAtMs - Date.now()) / 1000);
  // R2 SigV4 max presign TTL is 7 days (604800s); shares max at 24h (86400s).
  const expiresIn = Math.max(1, Math.min(86400, remainingSec));
  return getSignedUrl(
    getR2Client(),
    new GetObjectCommand({
      Bucket: getR2BucketName(),
      Key: params.objectKey,
    }),
    { expiresIn }
  );
}
