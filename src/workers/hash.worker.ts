/// <reference lib="webworker" />
import { createMD5, createSHA256 } from 'hash-wasm';

type WorkerRequest =
  | { id: number; type: 'fingerprint'; file: File }
  | { id: number; type: 'hashPartMd5'; blob: Blob }
  | { id: number; type: 'hashFileSha256'; file: File };

const SLICE_64K = 64 * 1024;
const CHUNK_2M = 2 * 1024 * 1024;
const CHUNK_4M = 4 * 1024 * 1024;

async function computeFingerprint(file: File): Promise<string> {
  const hasher = await createSHA256();
  hasher.init();

  if (file.size <= SLICE_64K * 3) {
    const buf = new Uint8Array(await file.arrayBuffer());
    hasher.update(buf);
    return hasher.digest('hex');
  }

  const midStart = Math.floor(file.size / 2) - SLICE_64K / 2;
  const ranges: Array<[number, number]> = [
    [0, SLICE_64K],
    [midStart, midStart + SLICE_64K],
    [file.size - SLICE_64K, file.size],
  ];

  for (const [start, end] of ranges) {
    const slice = file.slice(start, end);
    hasher.update(new Uint8Array(await slice.arrayBuffer()));
  }
  return hasher.digest('hex');
}

async function computePartMd5(blob: Blob): Promise<string> {
  const hasher = await createMD5();
  hasher.init();

  let offset = 0;
  while (offset < blob.size) {
    const end = Math.min(offset + CHUNK_2M, blob.size);
    const buf = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    hasher.update(buf);
    offset = end;
  }
  return hasher.digest('hex');
}

async function computeFileSha256(file: File, requestId: number): Promise<string> {
  const hasher = await createSHA256();
  hasher.init();

  const totalBytes = file.size;
  let offset = 0;
  while (offset < totalBytes) {
    const end = Math.min(offset + CHUNK_4M, totalBytes);
    const buf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    hasher.update(buf);
    offset = end;
    self.postMessage({
      id: requestId,
      type: 'progress',
      hashedBytes: offset,
      totalBytes,
    });
  }
  return hasher.digest('hex');
}

self.addEventListener('message', async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    let result: string;
    if (msg.type === 'fingerprint') {
      result = await computeFingerprint(msg.file);
    } else if (msg.type === 'hashPartMd5') {
      result = await computePartMd5(msg.blob);
    } else if (msg.type === 'hashFileSha256') {
      result = await computeFileSha256(msg.file, msg.id);
    } else {
      throw new Error('Unknown hash worker request type.');
    }
    self.postMessage({ id: msg.id, type: 'result', result });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Hashing failed inside worker.';
    self.postMessage({ id: msg.id, type: 'error', error: message });
  }
});
