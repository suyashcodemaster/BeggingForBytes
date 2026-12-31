'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { HashWorkerClient } from '@/lib/hash-client';
import { sanitizeClientFilename } from '@/lib/format';

export const MAX_FILE_BYTES = 524_288_000;
export const PART_SIZE_BYTES = 8_388_608;
const CONCURRENCY = 3;
const SIGN_BATCH_SIZE = 3; // Fix 6
const URL_REFRESH_BUFFER_MS = 60_000;
const MAX_PART_RETRIES = 6;
const MAX_REPAIR_CYCLES = 2;

export type UploadPhase =
  | 'IDLE'
  | 'FINGERPRINTING'
  | 'INITIATING'
  | 'VERIFYING_RESUME'
  | 'LOCKED_OTHER_TAB'
  | 'UPLOADING'
  | 'PAUSED_OFFLINE'
  | 'FINALIZING'
  | 'CANCELING'
  | 'COMPLETED'
  | 'ABORTED'
  | 'ERROR';

export type PartState = 'queued' | 'verifying' | 'verified' | 'uploading' | 'done' | 'failed';

export interface PartStatusInfo {
  partNumber: number;
  state: PartState;
  loadedBytes: number;
  totalBytes: number;
  retries: number;
}

export interface ShareReceipt {
  transferId: string;
  filename: string;
  sizeBytes: number;
  code: string;
  sharePath: string;
  sha256Hex: string;
  expiresAt: string;
}

export interface ServerPartsResponse {
  transferId: string;
  status: 'INITIATED' | 'COMPLETING';
  filename: string;
  sizeBytes: number;
  partSize: number;
  totalParts: number;
  lastModified: number;
  partialHash: string;
  expiryHours: 1 | 24;
  uploadExpiresAt: string;
  uploadMissing: boolean;
  uploadedParts: Array<{ partNumber: number; etag: string; size: number }>;
}

interface SignedUrlEntry {
  url: string;
  contentLength: number;
  expiresAtMs: number;
}

function getStorageKey(transferId: string) {
  return `bfb:upload:${transferId}`;
}

function saveHint(transferId: string, data: Record<string, unknown>) {
  try {
    localStorage.setItem(getStorageKey(transferId), JSON.stringify(data));
  } catch {
    // ignore storage quota errors
  }
}

function clearHint(transferId: string | null) {
  if (!transferId) return;
  try {
    localStorage.removeItem(getStorageKey(transferId));
  } catch {
    // ignore
  }
}

function stripQuotes(s: string | null | undefined): string {
  return (s ?? '').trim().replace(/^"|"$/g, '').toLowerCase();
}

function expectedPartLength(sizeBytes: number, totalParts: number, partNumber: number): number {
  return partNumber < totalParts ? PART_SIZE_BYTES : sizeBytes - (totalParts - 1) * PART_SIZE_BYTES;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function computeBackoffMs(attempt: number, retryAfterHeader?: string | null): number {
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(30_000, Math.max(500, secs * 1000));
    }
  }
  const cap = Math.min(30_000, 1000 * 2 ** attempt);
  return Math.floor(Math.random() * cap) + 250;
}

class RetryablePartError extends Error {
  refreshUrl: boolean;
  retryAfter?: string | null;
  constructor(message: string, options?: { refreshUrl?: boolean; retryAfter?: string | null }) {
    super(message);
    this.refreshUrl = Boolean(options?.refreshUrl);
    this.retryAfter = options?.retryAfter;
  }
}

class OfflineAbortError extends Error {
  constructor() {
    super('Network offline');
  }
}

class UserCancelError extends Error {
  constructor() {
    super('Upload canceled');
  }
}

export function useMultipartUpload() {
  const [phase, setPhase] = useState<UploadPhase>('IDLE');
  const [transferId, setTransferId] = useState<string | null>(null);
  const [filename, setFilename] = useState<string | null>(null);
  const [sizeBytes, setSizeBytes] = useState(0);
  const [totalParts, setTotalParts] = useState(0);
  const [parts, setParts] = useState<PartStatusInfo[]>([]);
  const [speedBytesPerSec, setSpeedBytesPerSec] = useState(0);
  const [hashProgress, setHashProgress] = useState<{ hashed: number; total: number } | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ShareReceipt | null>(null);
  const [canRetryBadParts, setCanRetryBadParts] = useState(false);

  const workerRef = useRef<HashWorkerClient | null>(null);
  const lockReleaseRef = useRef<(() => void) | null>(null);
  const cancelledRef = useRef(false);
  const offlineRef = useRef(false);
  const onlineWaitersRef = useRef<Array<() => void>>([]);
  const inFlightXhrsRef = useRef<Set<XMLHttpRequest>>(new Set());
  const signedUrlsRef = useRef<Map<number, SignedUrlEntry>>(new Map());
  const signInFlightRef = useRef<Promise<void> | null>(null);
  const partMd5sRef = useRef<Map<number, string>>(new Map());
  const activeFileRef = useRef<File | null>(null);
  const activeMetaRef = useRef<{
    transferId: string;
    filename: string;
    sizeBytes: number;
    totalParts: number;
    partSize: number;
    idempotencyKey?: string;
    lastModified?: number;
    partialHash?: string;
    expiryHours?: 1 | 24;
  } | null>(null);
  const speedSamplesRef = useRef<Array<{ t: number; bytes: number }>>([]);
  const lastLoadedByPartRef = useRef<Map<number, number>>(new Map());

  const getWorker = useCallback(() => {
    if (!workerRef.current) {
      workerRef.current = new HashWorkerClient();
    }
    return workerRef.current;
  }, []);

  const releaseUploadLock = useCallback(() => {
    const release = lockReleaseRef.current;
    lockReleaseRef.current = null;
    if (release) release();
  }, []);

  const acquireUploadLock = useCallback(async (tid: string): Promise<boolean> => {
    releaseUploadLock();
    if (typeof navigator === 'undefined' || !navigator.locks) {
      return true;
    }
    return new Promise<boolean>((resolve) => {
      navigator.locks
        .request(`relay-upload:${tid}`, { ifAvailable: true }, async (lock) => {
          if (!lock) {
            resolve(false);
            return;
          }
          await new Promise<void>((resolveRelease) => {
            lockReleaseRef.current = resolveRelease;
            resolve(true);
          });
        })
        .catch(() => {
          resolve(true);
        });
    });
  }, [releaseUploadLock]);

  const waitUntilOnline = useCallback(async () => {
    if (!offlineRef.current) return;
    await new Promise<void>((resolve) => {
      onlineWaitersRef.current.push(resolve);
    });
  }, []);

  useEffect(() => {
    const onOffline = () => {
      offlineRef.current = true;
      if (inFlightXhrsRef.current.size > 0) {
        for (const xhr of inFlightXhrsRef.current) {
          xhr.abort();
        }
        inFlightXhrsRef.current.clear();
      }
      setPhase((prev) => (prev === 'UPLOADING' ? 'PAUSED_OFFLINE' : prev));
      setSpeedBytesPerSec(0);
      setStatusMessage('Network offline — upload paused. Waiting for connection...');
    };

    const onOnline = () => {
      offlineRef.current = false;
      const waiters = onlineWaitersRef.current.splice(0, onlineWaitersRef.current.length);
      for (const resolve of waiters) resolve();
      setPhase((prev) => {
        if (prev === 'PAUSED_OFFLINE' && !cancelledRef.current) {
          setStatusMessage('Connection restored — resuming remaining parts...');
          return 'UPLOADING';
        }
        return prev;
      });
    };

    offlineRef.current = typeof navigator !== 'undefined' ? !navigator.onLine : false;
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);

    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      cancelledRef.current = true;
      for (const xhr of inFlightXhrsRef.current) xhr.abort();
      inFlightXhrsRef.current.clear();
      for (const resolve of onlineWaitersRef.current.splice(0)) resolve();
      releaseUploadLock();
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, [releaseUploadLock]);

  const updatePart = useCallback((partNumber: number, patch: Partial<PartStatusInfo>) => {
    setParts((prev) =>
      prev.map((p) => (p.partNumber === partNumber ? { ...p, ...patch } : p))
    );
  }, []);

  const recordLoadedDelta = useCallback((partNumber: number, loadedBytes: number) => {
    const prev = lastLoadedByPartRef.current.get(partNumber) ?? 0;
    const delta = loadedBytes - prev;
    if (delta > 0) {
      lastLoadedByPartRef.current.set(partNumber, loadedBytes);
      const now = Date.now();
      const samples = speedSamplesRef.current;
      samples.push({ t: now, bytes: delta });
      while (samples.length > 0 && now - samples[0].t > 4000) {
        samples.shift();
      }
      const totalWindowBytes = samples.reduce((acc, s) => acc + s.bytes, 0);
      const elapsedSec = samples.length > 1 ? Math.max(0.25, (now - samples[0].t) / 1000) : 0.25;
      setSpeedBytesPerSec(totalWindowBytes / elapsedSec);
    }
  }, []);

  const signUrlsForParts = useCallback(async (tid: string, needed: number[], forceRefresh = false) => {
    const now = Date.now();
    const toSign = needed.filter((pn) => {
      if (forceRefresh) return true;
      const entry = signedUrlsRef.current.get(pn);
      return !entry || entry.expiresAtMs - now < URL_REFRESH_BUFFER_MS;
    });
    if (toSign.length === 0) return;

    while (signInFlightRef.current) {
      await signInFlightRef.current;
    }

    const stillNeeded = toSign.filter((pn) => {
      if (forceRefresh) return true;
      const entry = signedUrlsRef.current.get(pn);
      return !entry || entry.expiresAtMs - Date.now() < URL_REFRESH_BUFFER_MS;
    });
    if (stillNeeded.length === 0) return;

    const batch = stillNeeded.slice(0, SIGN_BATCH_SIZE);
    const p = (async () => {
      if (offlineRef.current || (typeof navigator !== 'undefined' && !navigator.onLine)) {
        throw new OfflineAbortError();
      }
      let res: Response;
      try {
        res = await fetch(`/api/uploads/${tid}/parts/sign`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ partNumbers: batch }),
        });
      } catch {
        if (offlineRef.current || (typeof navigator !== 'undefined' && !navigator.onLine)) {
          throw new OfflineAbortError();
        }
        throw new RetryablePartError('Temporary network error while requesting upload URLs.');
      }
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        if (res.status === 429 || res.status >= 500) {
          throw new RetryablePartError(
            errJson.message || `Temporary error signing upload URLs (HTTP ${res.status}).`,
            { retryAfter: res.headers.get('Retry-After') }
          );
        }
        throw new Error(errJson.message || `Failed to sign upload URLs (HTTP ${res.status}).`);
      }
      const data = (await res.json()) as {
        urls: Array<{ partNumber: number; url: string; contentLength: number; expiresAt: string }>;
      };
      for (const u of data.urls) {
        signedUrlsRef.current.set(u.partNumber, {
          url: u.url,
          contentLength: u.contentLength,
          expiresAtMs: new Date(u.expiresAt).getTime(),
        });
      }
    })();

    signInFlightRef.current = p;
    try {
      await p;
    } finally {
      signInFlightRef.current = null;
    }
  }, []);

  const putPartWithXhr = useCallback(
    (partNumber: number, url: string, blob: Blob, expectedMd5: string): Promise<string> => {
      return new Promise<string>((resolve, reject) => {
        if (cancelledRef.current) {
          reject(new UserCancelError());
          return;
        }
        if (offlineRef.current) {
          reject(new OfflineAbortError());
          return;
        }

        const xhr = new XMLHttpRequest();
        inFlightXhrsRef.current.add(xhr);
        xhr.open('PUT', url, true);
        xhr.timeout = 120_000;
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');

        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            recordLoadedDelta(partNumber, ev.loaded);
            updatePart(partNumber, { loadedBytes: ev.loaded, state: 'uploading' });
          }
        };

        xhr.onload = () => {
          inFlightXhrsRef.current.delete(xhr);
          if (cancelledRef.current) {
            reject(new UserCancelError());
            return;
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            const etag = stripQuotes(xhr.getResponseHeader('ETag'));
            if (etag && etag !== expectedMd5) {
              // Fix 5: mismatched ETag retries only this part
              reject(new RetryablePartError(`Part ${partNumber} ETag mismatch after upload.`, { refreshUrl: false }));
              return;
            }
            resolve(etag || expectedMd5);
            return;
          }
          if (xhr.status === 403) {
            reject(new RetryablePartError(`Signed URL expired for part ${partNumber}.`, { refreshUrl: true }));
            return;
          }
          if (xhr.status === 408 || xhr.status === 425 || xhr.status === 429 || xhr.status >= 500) {
            reject(
              new RetryablePartError(`HTTP ${xhr.status} uploading part ${partNumber}.`, {
                retryAfter: xhr.getResponseHeader('Retry-After'),
              })
            );
            return;
          }
          reject(new Error(`Storage rejected part ${partNumber} (HTTP ${xhr.status}).`));
        };

        xhr.onerror = () => {
          inFlightXhrsRef.current.delete(xhr);
          if (cancelledRef.current) {
            reject(new UserCancelError());
            return;
          }
          if (offlineRef.current || (typeof navigator !== 'undefined' && !navigator.onLine)) {
            reject(new OfflineAbortError());
            return;
          }
          reject(new RetryablePartError(`Network/CORS error on part ${partNumber}.`, { refreshUrl: true }));
        };

        xhr.ontimeout = () => {
          inFlightXhrsRef.current.delete(xhr);
          if (cancelledRef.current) {
            reject(new UserCancelError());
            return;
          }
          reject(new RetryablePartError(`Timeout uploading part ${partNumber}.`));
        };

        xhr.onabort = () => {
          inFlightXhrsRef.current.delete(xhr);
          if (cancelledRef.current) {
            reject(new UserCancelError());
          } else {
            reject(new OfflineAbortError());
          }
        };

        xhr.send(blob);
      });
    },
    [recordLoadedDelta, updatePart]
  );

  const runUploadAndFinalize = useCallback(
    async (initialQueue: number[], skipUploadStraightToComplete = false) => {
      const file = activeFileRef.current;
      const meta = activeMetaRef.current;
      if (!file || !meta) throw new Error('No active upload file.');
      const worker = getWorker();

      let repairCycle = 0;
      let queue = [...initialQueue];
      let skipUpload = skipUploadStraightToComplete;

      while (true) {
        if (!skipUpload && queue.length > 0) {
          setPhase(offlineRef.current ? 'PAUSED_OFFLINE' : 'UPLOADING');
          setStatusMessage(
            offlineRef.current
              ? 'Network offline — upload paused. Waiting for connection...'
              : `Uploading ${queue.length} remaining part${queue.length === 1 ? '' : 's'}...`
          );

          const pending = [...queue];
          const inProgressFatal: Error[] = [];

          const workerLoop = async () => {
            while (pending.length > 0) {
              if (cancelledRef.current || inProgressFatal.length > 0) return;

              if (offlineRef.current) {
                await waitUntilOnline();
                if (cancelledRef.current || inProgressFatal.length > 0) return;
              }

              const partNumber = pending.shift();
              if (partNumber === undefined) return;

              const start = (partNumber - 1) * meta.partSize;
              const end = Math.min(start + meta.partSize, meta.sizeBytes);
              const blob = file.slice(start, end);
              const expectedLen = end - start;

              let partMd5 = partMd5sRef.current.get(partNumber);
              if (!partMd5) {
                updatePart(partNumber, { state: 'verifying', totalBytes: expectedLen });
                partMd5 = await worker.hashPartMd5(blob);
                partMd5sRef.current.set(partNumber, partMd5);
              }

              let attempt = 0;
              let refreshedOnOpaque = false;
              let uploaded = false;

              while (!uploaded) {
                if (cancelledRef.current) throw new UserCancelError();
                if (offlineRef.current) {
                  setPhase('PAUSED_OFFLINE');
                  setStatusMessage('Network offline — upload paused. Waiting for connection...');
                  await waitUntilOnline();
                  if (cancelledRef.current) throw new UserCancelError();
                  setPhase('UPLOADING');
                }

                try {
                  const candidateBatch = [partNumber, ...pending.slice(0, SIGN_BATCH_SIZE - 1)];
                  const cached = signedUrlsRef.current.get(partNumber);
                  if (!cached || cached.expiresAtMs - Date.now() < URL_REFRESH_BUFFER_MS) {
                    await signUrlsForParts(meta.transferId, candidateBatch, false);
                  }
                  const entry = signedUrlsRef.current.get(partNumber);
                  if (!entry) {
                    await signUrlsForParts(meta.transferId, [partNumber], true);
                  }
                  const activeEntry = signedUrlsRef.current.get(partNumber);
                  if (!activeEntry) {
                    throw new Error(`Could not obtain upload URL for part ${partNumber}.`);
                  }

                  updatePart(partNumber, { state: 'uploading', loadedBytes: 0, totalBytes: expectedLen, retries: attempt });
                  lastLoadedByPartRef.current.set(partNumber, 0);

                  await putPartWithXhr(partNumber, activeEntry.url, blob, partMd5);
                  updatePart(partNumber, { state: 'done', loadedBytes: expectedLen, totalBytes: expectedLen, retries: attempt });
                  uploaded = true;
                } catch (err) {
                  if (err instanceof UserCancelError) throw err;
                  if (
                    err instanceof OfflineAbortError ||
                    offlineRef.current ||
                    (typeof navigator !== 'undefined' && !navigator.onLine)
                  ) {
                    // Offline pauses cleanly without consuming retry budget
                    lastLoadedByPartRef.current.set(partNumber, 0);
                    updatePart(partNumber, { state: 'queued', loadedBytes: 0 });
                    setPhase((prev) => (prev === 'UPLOADING' ? 'PAUSED_OFFLINE' : prev));
                    continue;
                  }
                  if (err instanceof RetryablePartError) {
                    if (err.refreshUrl && !refreshedOnOpaque) {
                      refreshedOnOpaque = true;
                      signedUrlsRef.current.delete(partNumber);
                      try {
                        await signUrlsForParts(meta.transferId, [partNumber], true);
                      } catch (signErr) {
                        if (signErr instanceof OfflineAbortError) {
                          lastLoadedByPartRef.current.set(partNumber, 0);
                          updatePart(partNumber, { state: 'queued', loadedBytes: 0 });
                          setPhase((prev) => (prev === 'UPLOADING' ? 'PAUSED_OFFLINE' : prev));
                          continue;
                        }
                        // fall through to backoff
                      }
                      continue;
                    }
                    attempt += 1;
                    if (attempt > MAX_PART_RETRIES) {
                      updatePart(partNumber, { state: 'failed', retries: attempt });
                      inProgressFatal.push(new Error(`Part ${partNumber} failed after ${MAX_PART_RETRIES} retries.`));
                      return;
                    }
                    updatePart(partNumber, { state: 'queued', loadedBytes: 0, retries: attempt });
                    lastLoadedByPartRef.current.set(partNumber, 0);
                    await sleep(computeBackoffMs(attempt, err.retryAfter));
                    continue;
                  }
                  const fatal = err instanceof Error ? err : new Error(`Part ${partNumber} failed.`);
                  updatePart(partNumber, { state: 'failed' });
                  inProgressFatal.push(fatal);
                  return;
                }
              }
            }
          };

          const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => workerLoop());
          await Promise.all(workers);

          if (cancelledRef.current) throw new UserCancelError();
          if (inProgressFatal.length > 0) throw inProgressFatal[0];
        }

        // All parts uploaded — NEVER label "Uploaded" until /complete returns 200 OK!
        setSpeedBytesPerSec(0);
        setPhase('FINALIZING');
        setStatusMessage('Verifying integrity on server...');

        // Ensure we have MD5 for every part (needed when jumping straight to /complete for uploadMissing)
        for (let pn = 1; pn <= meta.totalParts; pn++) {
          if (!partMd5sRef.current.has(pn)) {
            const s = (pn - 1) * meta.partSize;
            const e = Math.min(s + meta.partSize, meta.sizeBytes);
            const md5 = await worker.hashPartMd5(file.slice(s, e));
            partMd5sRef.current.set(pn, md5);
          }
        }

        // Stream whole-file SHA-256 in constant memory inside Web Worker
        setHashProgress({ hashed: 0, total: meta.sizeBytes });
        const sha256Hex = await worker.hashFileSha256(file, (hashed, total) => {
          setHashProgress({ hashed, total });
        });
        setHashProgress(null);

        if (cancelledRef.current) throw new UserCancelError();

        const partsPayload = Array.from({ length: meta.totalParts }, (_, idx) => ({
          partNumber: idx + 1,
          md5Hex: partMd5sRef.current.get(idx + 1)!,
        }));

        let compRes: Response | null = null;
        for (let compAttempt = 0; compAttempt < 3; compAttempt++) {
          if (cancelledRef.current) throw new UserCancelError();
          if (offlineRef.current || (typeof navigator !== 'undefined' && !navigator.onLine)) {
            setPhase('PAUSED_OFFLINE');
            setStatusMessage('Network offline — waiting to finalize upload...');
            await waitUntilOnline();
            if (cancelledRef.current) throw new UserCancelError();
            setPhase('FINALIZING');
            setStatusMessage('Verifying integrity on server...');
          }
          try {
            compRes = await fetch(`/api/uploads/${meta.transferId}/complete`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sha256Hex, parts: partsPayload }),
            });
            break;
          } catch {
            if (offlineRef.current || (typeof navigator !== 'undefined' && !navigator.onLine)) {
              compAttempt -= 1;
              continue;
            }
            if (compAttempt === 2) {
              throw new Error('Lost connection while verifying upload on server. Refresh and resume to retry.');
            }
            await sleep(computeBackoffMs(compAttempt));
          }
        }
        if (!compRes) {
          throw new Error('Could not complete upload verification.');
        }

        const compJson = await compRes.json().catch(() => ({}));

        if (compRes.ok) {
          clearHint(meta.transferId);
          setReceipt({
            transferId: compJson.transferId,
            filename: meta.filename,
            sizeBytes: meta.sizeBytes,
            code: compJson.code,
            sharePath: compJson.sharePath,
            sha256Hex: compJson.sha256Hex,
            expiresAt: compJson.expiresAt,
          });
          setStatusMessage(null);
          setError(null);
          setCanRetryBadParts(false);
          setPhase('COMPLETED');
          releaseUploadLock();
          return;
        }

        // Fix 5: Bad/missing parts do NOT abort the upload — re-upload ONLY affected parts!
        if (compRes.status === 422 && compJson.error === 'INTEGRITY_CHECK_FAILED' && compJson.details) {
          const missing = (compJson.details.missingParts ?? []) as number[];
          const bad = ((compJson.details.badParts ?? []) as Array<{ partNumber: number }>).map(
            (b) => b.partNumber
          );
          const toReupload = Array.from(new Set([...missing, ...bad])).sort((a, b) => a - b);

          if (toReupload.length > 0 && repairCycle < MAX_REPAIR_CYCLES) {
            repairCycle += 1;
            setWarnings((prev) => [
              ...prev,
              `Re-uploading ${toReupload.length} part${toReupload.length === 1 ? '' : 's'} flagged by server check: ${toReupload.join(', ')}.`,
            ]);
            for (const pn of toReupload) {
              signedUrlsRef.current.delete(pn);
              lastLoadedByPartRef.current.set(pn, 0);
              const s = (pn - 1) * meta.partSize;
              const e = Math.min(s + meta.partSize, meta.sizeBytes);
              updatePart(pn, { state: 'queued', loadedBytes: 0, totalBytes: e - s });
            }
            queue = toReupload;
            skipUpload = false;
            continue;
          }

          setCanRetryBadParts(toReupload.length > 0);
          throw new Error(compJson.message || 'Server integrity verification failed.');
        }

        throw new Error(compJson.message || `Finalization failed (HTTP ${compRes.status}).`);
      }
    },
    [getWorker, putPartWithXhr, releaseUploadLock, signUrlsForParts, updatePart, waitUntilOnline]
  );

  const startUpload = useCallback(
    async (file: File, expiryHours: 1 | 24) => {
      setError(null);
      setWarnings([]);
      setReceipt(null);
      setCanRetryBadParts(false);
      cancelledRef.current = false;
      signedUrlsRef.current.clear();
      partMd5sRef.current.clear();
      lastLoadedByPartRef.current.clear();
      speedSamplesRef.current = [];
      setSpeedBytesPerSec(0);
      setHashProgress(null);

      if (file.size < 1 || file.size > MAX_FILE_BYTES) {
        setPhase('ERROR');
        setError('File size must be between 1 byte and 500 MiB (524,288,000 bytes).');
        return;
      }

      const safeName = sanitizeClientFilename(file.name);
      setFilename(safeName);
      setSizeBytes(file.size);
      activeFileRef.current = file;

      try {
        setPhase('FINGERPRINTING');
        setStatusMessage('Computing file fingerprint...');
        const partialHash = await getWorker().fingerprint(file);
        if (cancelledRef.current) return;

        setPhase('INITIATING');
        setStatusMessage('Reserving quota and initializing upload session...');
        const idempotencyKey = crypto.randomUUID();
        const startRes = await fetch('/api/uploads/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idempotencyKey,
            filename: safeName,
            sizeBytes: file.size,
            lastModified: file.lastModified,
            partialHash,
            expiryHours,
          }),
        });
        const startJson = await startRes.json().catch(() => ({}));
        if (!startRes.ok) {
          throw new Error(startJson.message || `Could not start upload (HTTP ${startRes.status}).`);
        }

        const tid = startJson.transferId as string;
        const tParts = startJson.totalParts as number;
        const pSize = startJson.partSize as number;

        setTransferId(tid);
        setTotalParts(tParts);
        activeMetaRef.current = {
          transferId: tid,
          filename: safeName,
          sizeBytes: file.size,
          totalParts: tParts,
          partSize: pSize,
          idempotencyKey,
          lastModified: file.lastModified,
          partialHash,
          expiryHours,
        };
        saveHint(tid, {
          transferId: tid,
          idempotencyKey,
          filename: safeName,
          sizeBytes: file.size,
          lastModified: file.lastModified,
          partialHash,
          expiryHours,
        });

        const locked = await acquireUploadLock(tid);
        if (!locked) {
          setPhase('LOCKED_OTHER_TAB');
          setStatusMessage('This transfer is actively uploading in another tab.');
          return;
        }

        const initialParts: PartStatusInfo[] = Array.from({ length: tParts }, (_, idx) => {
          const pn = idx + 1;
          return {
            partNumber: pn,
            state: 'queued',
            loadedBytes: 0,
            totalBytes: expectedPartLength(file.size, tParts, pn),
            retries: 0,
          };
        });
        setParts(initialParts);

        await runUploadAndFinalize(initialParts.map((p) => p.partNumber), false);
      } catch (err) {
        releaseUploadLock();
        if (err instanceof UserCancelError) return;
        setPhase('ERROR');
        setError(err instanceof Error ? err.message : 'Upload failed.');
        setStatusMessage(null);
      }
    },
    [acquireUploadLock, getWorker, releaseUploadLock, runUploadAndFinalize]
  );

  const resumeUpload = useCallback(
    async (tid: string, file: File) => {
      setError(null);
      setWarnings([]);
      setReceipt(null);
      setCanRetryBadParts(false);
      cancelledRef.current = false;
      signedUrlsRef.current.clear();
      partMd5sRef.current.clear();
      lastLoadedByPartRef.current.clear();
      speedSamplesRef.current = [];
      setSpeedBytesPerSec(0);
      setHashProgress(null);
      setTransferId(tid);

      // Acquire Web Lock FIRST so a second tab emits ZERO /parts, /parts/sign, or PUT requests!
      const locked = await acquireUploadLock(tid);
      if (!locked) {
        setPhase('LOCKED_OTHER_TAB');
        setStatusMessage('This transfer is actively uploading in another tab.');
        return;
      }

      try {
        setPhase('VERIFYING_RESUME');
        setStatusMessage('Checking uploaded parts on server...');

        const partsRes = await fetch(`/api/uploads/${tid}/parts`);
        const server = (await partsRes.json().catch(() => ({}))) as ServerPartsResponse & { message?: string };
        if (!partsRes.ok) {
          throw new Error(server.message || `Could not load upload state (HTTP ${partsRes.status}).`);
        }

        const safeName = sanitizeClientFilename(file.name);
        if (file.size !== server.sizeBytes || safeName !== server.filename) {
          throw new Error(
            `File mismatch: expected "${server.filename}" (${server.sizeBytes} bytes), got "${safeName}" (${file.size} bytes).`
          );
        }
        if (file.lastModified !== server.lastModified) {
          setWarnings((prev) => [
            ...prev,
            'File modified timestamp differs from the original session; verifying fingerprint and every part checksum.',
          ]);
        }

        setStatusMessage('Verifying file fingerprint...');
        const worker = getWorker();
        const partialHash = await worker.fingerprint(file);
        if (partialHash !== server.partialHash) {
          throw new Error(
            'File fingerprint mismatch — this does not match the original file. Zero bytes were uploaded.'
          );
        }

        setFilename(server.filename);
        setSizeBytes(server.sizeBytes);
        setTotalParts(server.totalParts);
        activeFileRef.current = file;
        activeMetaRef.current = {
          transferId: server.transferId,
          filename: server.filename,
          sizeBytes: server.sizeBytes,
          totalParts: server.totalParts,
          partSize: server.partSize,
          expiryHours: server.expiryHours,
          lastModified: server.lastModified,
          partialHash: server.partialHash,
        };

        const partStateList: PartStatusInfo[] = Array.from({ length: server.totalParts }, (_, idx) => {
          const pn = idx + 1;
          return {
            partNumber: pn,
            state: 'queued',
            loadedBytes: 0,
            totalBytes: expectedPartLength(server.sizeBytes, server.totalParts, pn),
            retries: 0,
          };
        });
        setParts(partStateList);

        // Fix 2 + Fix 4: if upload is missing on R2 (e.g. COMPLETING timed out after R2 committed),
        // jump straight to /complete so HeadObject reconciles!
        if (server.uploadMissing) {
          setStatusMessage('Upload session already closed on storage — verifying final object...');
          await runUploadAndFinalize([], true);
          return;
        }

        setStatusMessage(`Verifying existing parts (${server.uploadedParts.length} found on server)...`);
        const serverByPart = new Map(server.uploadedParts.map((p) => [p.partNumber, p]));
        const queue: number[] = [];
        const localWarnings: string[] = [];

        for (let pn = 1; pn <= server.totalParts; pn++) {
          if (cancelledRef.current) throw new UserCancelError();
          const s = (pn - 1) * server.partSize;
          const e = Math.min(s + server.partSize, server.sizeBytes);
          const expectedLen = e - s;
          const sp = serverByPart.get(pn);

          if (!sp) {
            queue.push(pn);
            continue;
          }

          updatePart(pn, { state: 'verifying', totalBytes: expectedLen });
          const localMd5 = await worker.hashPartMd5(file.slice(s, e));
          if (sp.size === expectedLen && stripQuotes(sp.etag) === localMd5) {
            partMd5sRef.current.set(pn, localMd5);
            updatePart(pn, { state: 'verified', loadedBytes: expectedLen, totalBytes: expectedLen });
          } else {
            // Fix 5: Do NOT abort the upload — re-upload ONLY the mismatched part!
            localWarnings.push(`Part ${pn} failed checksum verification and will be re-uploaded.`);
            partMd5sRef.current.set(pn, localMd5);
            updatePart(pn, { state: 'queued', loadedBytes: 0, totalBytes: expectedLen });
            queue.push(pn);
          }
        }

        if (localWarnings.length > 0) {
          setWarnings((prev) => [...prev, ...localWarnings]);
        }

        await runUploadAndFinalize(queue, queue.length === 0);
      } catch (err) {
        releaseUploadLock();
        if (err instanceof UserCancelError) return;
        setPhase('ERROR');
        setError(err instanceof Error ? err.message : 'Resume failed.');
        setStatusMessage(null);
      }
    },
    [acquireUploadLock, getWorker, releaseUploadLock, runUploadAndFinalize, updatePart]
  );

  const retryFailedParts = useCallback(async () => {
    const file = activeFileRef.current;
    const meta = activeMetaRef.current;
    if (!file || !meta) return;
    setError(null);
    setCanRetryBadParts(false);
    cancelledRef.current = false;

    const locked = await acquireUploadLock(meta.transferId);
    if (!locked) {
      setPhase('LOCKED_OTHER_TAB');
      setStatusMessage('This transfer is actively uploading in another tab.');
      return;
    }

    const toRetry = parts
      .filter((p) => p.state === 'queued' || p.state === 'failed')
      .map((p) => p.partNumber);
    try {
      await runUploadAndFinalize(toRetry, toRetry.length === 0);
    } catch (err) {
      releaseUploadLock();
      if (err instanceof UserCancelError) return;
      setPhase('ERROR');
      setError(err instanceof Error ? err.message : 'Retry failed.');
      setStatusMessage(null);
    }
  }, [acquireUploadLock, parts, releaseUploadLock, runUploadAndFinalize]);

  const cancelUpload = useCallback(
    async (explicitTransferId?: string) => {
      const tid = explicitTransferId ?? transferId;
      cancelledRef.current = true;
      for (const xhr of inFlightXhrsRef.current) xhr.abort();
      inFlightXhrsRef.current.clear();
      for (const resolve of onlineWaitersRef.current.splice(0)) resolve();

      if (!tid) {
        releaseUploadLock();
        setPhase('IDLE');
        setStatusMessage(null);
        return;
      }

      // Non-optimistic: display "Canceling..." until server confirms abort!
      setPhase('CANCELING');
      setStatusMessage('Canceling upload and releasing quota...');
      setError(null);
      try {
        const res = await fetch(`/api/uploads/${tid}/abort`, { method: 'POST' });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(json.message || `Could not cancel upload (HTTP ${res.status}).`);
        }
        clearHint(tid);
        releaseUploadLock();
        setPhase('ABORTED');
        setStatusMessage('Upload canceled and reserved quota released.');
      } catch (err) {
        releaseUploadLock();
        setPhase('ERROR');
        setError(err instanceof Error ? err.message : 'Failed to confirm cancellation.');
        setStatusMessage(null);
      }
    },
    [releaseUploadLock, transferId]
  );

  const reset = useCallback(() => {
    cancelledRef.current = true;
    for (const xhr of inFlightXhrsRef.current) xhr.abort();
    inFlightXhrsRef.current.clear();
    releaseUploadLock();
    activeFileRef.current = null;
    activeMetaRef.current = null;
    signedUrlsRef.current.clear();
    partMd5sRef.current.clear();
    lastLoadedByPartRef.current.clear();
    speedSamplesRef.current = [];
    setPhase('IDLE');
    setTransferId(null);
    setFilename(null);
    setSizeBytes(0);
    setTotalParts(0);
    setParts([]);
    setSpeedBytesPerSec(0);
    setHashProgress(null);
    setStatusMessage(null);
    setWarnings([]);
    setError(null);
    setReceipt(null);
    setCanRetryBadParts(false);
  }, [releaseUploadLock]);

  const uploadedBytes = parts.reduce((sum, p) => sum + p.loadedBytes, 0);
  const completedPartsCount = parts.filter((p) => p.state === 'done' || p.state === 'verified').length;

  return {
    phase,
    transferId,
    filename,
    sizeBytes,
    totalParts,
    parts,
    uploadedBytes,
    completedPartsCount,
    speedBytesPerSec,
    hashProgress,
    statusMessage,
    warnings,
    error,
    receipt,
    canRetryBadParts,
    startUpload,
    resumeUpload,
    retryFailedParts,
    cancelUpload,
    reset,
  };
}
