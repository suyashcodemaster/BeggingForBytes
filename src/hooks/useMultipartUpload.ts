'use client';

import { useEffect, useRef, useState } from 'react';
import { HashWorkerClient } from '@/lib/hash-client';
import { sanitizeClientFilename } from '@/lib/format';
import { UploadError, UploadTransport } from '@/lib/upload-transport';
import {
  MAX_FILE_BYTES,
  PART_SIZE_BYTES,
  computeExpectedPartLength,
  computeTotalParts,
} from '@/lib/validation';

export { MAX_FILE_BYTES, PART_SIZE_BYTES };

type Phase =
  | 'IDLE'
  | 'FINGERPRINTING'
  | 'INITIATING'
  | 'VERIFYING_RESUME'
  | 'LOCKED_OTHER_TAB'
  | 'UPLOADING'
  | 'PAUSED'
  | 'PAUSED_OFFLINE'
  | 'FINALIZING'
  | 'CANCELING'
  | 'COMPLETED'
  | 'ABORTED'
  | 'ERROR';

export interface PartStatusInfo {
  partNumber: number;
  state: 'queued' | 'verifying' | 'verified' | 'uploading' | 'done' | 'failed';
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

interface Session {
  transferId: string;
  filename: string;
  sizeBytes: number;
  lastModified: number;
  partialHash: string;
  sha256Hex: string | null;
  expiryHours: 1 | 24;
  uploadMissing: boolean;
  restartKey?: string;
  uploadedParts: { partNumber: number; etag: string; size: number }[];
}

interface Attempt {
  file: File;
  expiryHours: 1 | 24;
  key: string;
  id?: string;
}

interface State {
  phase: Phase;
  statusMessage: string;
  filename: string;
  sizeBytes: number;
  parts: PartStatusInfo[];
  speedBytesPerSec: number;
  hashProgress?: { hashed: number; total: number };
  warnings: string[];
  error?: string;
  receipt?: ShareReceipt;
}

const initial: State = {
  phase: 'IDLE',
  statusMessage: '',
  filename: '',
  sizeBytes: 0,
  parts: [],
  speedBytesPerSec: 0,
  warnings: [],
};

export function useMultipartUpload() {
  const [state, set] = useState(initial);
  const current = useRef<{ transport: UploadTransport; hashes: HashWorkerClient } | null>(null);
  const paused = useRef(false);
  const last = useRef<Attempt | null>(null);

  function stop() {
    const task = current.current;
    current.current = null;
    paused.current = false;
    task?.transport.close();
    task?.hashes.terminate();
  }

  useEffect(() => () => stop(), []);

  async function run(attempt: Attempt) {
    if (current.current) return;
    last.current = attempt;
    const { file } = attempt;
    const filename = sanitizeClientFilename(file.name);
    const sizeBytes = file.size;
    const total = computeTotalParts(sizeBytes);
    if (sizeBytes < 1 || sizeBytes > MAX_FILE_BYTES) {
      set({ ...initial, phase: 'ERROR', error: 'Choose a non-empty file up to 500 MiB.' });
      return;
    }

    let phase: Phase = 'FINGERPRINTING';
    let message = 'Checking file…';
    let disconnected = false;
    const patch = (change: Partial<State>) => {
      if (current.current?.transport === transport) set((prev) => ({ ...prev, ...change }));
    };
    function status(next: Phase, text: string) {
      phase = next;
      message = text;
      if (paused.current) return;
      patch(
        disconnected
          ? {
              phase: 'PAUSED_OFFLINE',
              statusMessage: 'Network offline — upload paused. Reconnecting automatically…',
              speedBytesPerSec: 0,
            }
          : { phase, statusMessage: message }
      );
    }
    const transport = new UploadTransport((offline) => {
      disconnected = offline;
      status(phase, message);
    });
    let hashes: HashWorkerClient;
    try {
      hashes = new HashWorkerClient();
    } catch {
      transport.close();
      set({ ...initial, phase: 'ERROR', error: 'Could not start the file checker. Reload and try again.' });
      return;
    }
    current.current = { transport, hashes };
    const parts: PartStatusInfo[] = Array.from({ length: total }, (_, i) => ({
      partNumber: i + 1,
      state: 'queued',
      retries: 0,
      loadedBytes: 0,
      totalBytes: computeExpectedPartLength(sizeBytes, total, i + 1),
    }));
    set({ ...initial, phase, statusMessage: message, filename, sizeBytes, parts: [...parts] });
    const update = (n: number, changes: Partial<PartStatusInfo>) => {
      parts[n - 1] = { ...parts[n - 1], ...changes };
      patch({ parts: [...parts] });
    };
    const slice = (n: number) => file.slice((n - 1) * PART_SIZE_BYTES, n * PART_SIZE_BYTES);
    const md5s = new Map<number, string>();
    const warnings: string[] = [];

    async function check(server?: Session) {
      if (server && (sizeBytes !== server.sizeBytes || filename !== server.filename)) {
        throw new Error(`File mismatch. Choose the original “${server.filename}”.`);
      }
      const partialHash = await hashes.fingerprint(file);
      if (server && server.partialHash !== partialHash)
        throw new Error('File fingerprint mismatch. Choose the original file.');
      status('FINGERPRINTING', 'Checking the entire file on this device…');
      const sha256Hex = await hashes.hashFileSha256(file, (hashed, total) =>
        patch({ hashProgress: { hashed, total } })
      );
      patch({ hashProgress: undefined });
      if (server?.sha256Hex && sha256Hex !== server.sha256Hex) {
        throw new Error('The file contents changed. Choose the original file or start a new transfer.');
      }
      if (server && file.lastModified !== server.lastModified) {
        if (!server.sha256Hex)
          throw new Error('The file was modified. This older upload requires the original file.');
        warnings.push('The modification date changed. The full file checksum matches.');
        patch({ warnings: [...warnings] });
      }
      return { partialHash, sha256Hex };
    }

    async function start(digest: Awaited<ReturnType<typeof check>>, server?: Session) {
      status('INITIATING', 'Reserving space for this upload…');
      const result = await transport.json<{ transferId: string }>('/api/uploads/start', {
        idempotencyKey: server?.restartKey ?? attempt.key,
        filename,
        sizeBytes,
        lastModified: server?.lastModified ?? file.lastModified,
        partialHash: digest.partialHash,
        sha256Hex: server ? (server.sha256Hex ?? undefined) : digest.sha256Hex,
        expiryHours: server?.expiryHours ?? attempt.expiryHours,
      });
      attempt.id = result.transferId;
      return result.transferId;
    }

    async function send(id: string, sha256Hex: string, server?: Session) {
      const listed = new Map(server?.uploadedParts.map((p) => [p.partNumber, p]));
      const reconcile = server?.uploadMissing && !server.restartKey;
      let queue: number[] = [];
      if (server) status('VERIFYING_RESUME', 'Verifying existing parts against your file…');
      for (let n = 1; n <= total; n++) {
        const found = listed.get(n);
        if (!found && !reconcile) {
          queue.push(n);
          continue;
        }
        update(n, { state: 'verifying' });
        const md5 = await hashes.hashPartMd5(slice(n));
        md5s.set(n, md5);
        if (reconcile || (found?.size === parts[n - 1].totalBytes && found.etag === md5)) {
          update(n, { state: 'verified', loadedBytes: parts[n - 1].totalBytes });
        } else {
          warnings.push(`Part ${n} will be repaired.`);
          queue.push(n);
        }
      }
      patch({ warnings: [...warnings] });

      for (let repairs = 0; ; repairs++) {
        if (queue.length) {
          status('UPLOADING', 'Sending directly to private storage…');
          const samples: { time: number; bytes: number }[] = [];
          async function uploadNext() {
            while (queue.length) {
              await transport.ready();
              const n = queue.shift();
              if (n === undefined) return;
              const blob = slice(n);
              update(n, { state: 'verifying', loadedBytes: 0 });
              const md5 = md5s.get(n) ?? (await hashes.hashPartMd5(blob));
              md5s.set(n, md5);
              try {
                await transport.upload(id, n, queue, blob, md5, (loadedBytes, retries) => {
                  const time = performance.now();
                  const bytes = Math.max(0, loadedBytes - parts[n - 1].loadedBytes);
                  samples.push({ time, bytes });
                  while (samples.length > 1 && time - samples[0].time > 4000) samples.shift();
                  const elapsed = Math.max(250, time - samples[0].time);
                  patch({
                    speedBytesPerSec:
                      (samples.reduce((sum, sample) => sum + sample.bytes, 0) * 1000) / elapsed,
                  });
                  update(n, { state: 'uploading', loadedBytes, retries });
                });
                update(n, { state: 'done', loadedBytes: blob.size });
              } catch (err) {
                update(n, { state: 'failed' });
                throw err;
              }
            }
          }
          await Promise.all(Array.from({ length: Math.min(3, queue.length) }, uploadNext));
        }

        await transport.ready();
        status('FINALIZING', 'Verifying integrity on server…');
        patch({ speedBytesPerSec: 0 });
        try {
          const receipt = await transport.json<ShareReceipt>(`/api/uploads/${id}/complete`, {
            sha256Hex,
            parts: parts.map(({ partNumber }) => ({ partNumber, md5Hex: md5s.get(partNumber) })),
          });
          if (!receipt.code || receipt.sha256Hex !== sha256Hex)
            throw new Error('Verification failed. Check History.');
          patch({ phase: 'COMPLETED', receipt: { ...receipt, filename, sizeBytes }, statusMessage: '' });
          last.current = null;
          return;
        } catch (err) {
          if (!(err instanceof UploadError) || err.status !== 422 || repairs >= 2) throw err;
          const details = err.body.details;
          queue = [
            ...new Set([
              ...(details?.missingParts ?? []),
              ...(details?.badParts ?? []).map((p) => p.partNumber),
            ]),
          ];
          if (!queue.length) throw err;
          warnings.push(`Retrying damaged parts ${queue.join(', ')}.`);
          patch({ warnings: [...warnings] });
        }
      }
    }

    try {
      const tid = attempt.id;
      const digest = !tid ? await check() : undefined;
      const id = tid ?? (await start(digest!));
      await transport.ready();
      const locked = async () => {
        await transport.ready();
        if (digest) return send(id, digest.sha256Hex);
        status('VERIFYING_RESUME', 'Checking saved parts…');
        const server = await transport.json<Session>(`/api/uploads/${id}/parts`);
        const verified = await check(server);
        if (server.restartKey) await start(verified, server);
        await send(id, verified.sha256Hex, server);
      };
      if (navigator.locks) {
        await navigator.locks.request(`relay-upload:${id}`, { ifAvailable: true }, async (lock) => {
          if (!lock) return patch({ phase: 'LOCKED_OTHER_TAB' });
          await locked();
        });
      } else {
        await locked();
      }
    } catch (err) {
      if (err instanceof UploadError && err.body.details?.transferId)
        attempt.id = err.body.details.transferId;
      patch({
        phase: 'ERROR',
        error: err instanceof Error ? err.message : 'Transfer interrupted. Resume from Send.',
      });
    } finally {
      if (current.current?.transport === transport) stop();
    }
  }

  async function cancelUpload() {
    const id = last.current?.id;
    stop();
    last.current = null;
    if (!id) {
      set(initial);
      return;
    }
    set((prev) => ({ ...prev, phase: 'CANCELING', statusMessage: 'Confirming cancellation…' }));
    try {
      const res = await fetch(`/api/uploads/${id}/abort`, {
        method: 'POST',
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error();
      set({ ...initial, phase: 'ABORTED' });
    } catch {
      set({
        ...initial,
        phase: 'ERROR',
        error: 'Cancellation unconfirmed. Check History or retry cancellation from Send.',
      });
    }
  }

  return {
    ...state,
    totalParts: state.parts.length,
    uploadedBytes: state.parts.reduce((sum, p) => sum + p.loadedBytes, 0),
    completedPartsCount: state.parts.filter((p) => ['done', 'verified'].includes(p.state)).length,
    startUpload: (file: File, expiryHours: 1 | 24) => run({ file, expiryHours, key: crypto.randomUUID() }),
    resumeUpload: (id: string, file: File) => run({ file, id, expiryHours: 24, key: '' }),
    canRetry: state.phase === 'ERROR' && Boolean(last.current),
    retryUpload: () => last.current && run(last.current),
    pause: (value: boolean) => {
      if (!current.current) return;
      paused.current = value;
      current.current.transport.pause(value);
      set((prev) => ({
        ...prev,
        speedBytesPerSec: 0,
        phase: value ? 'PAUSED' : 'UPLOADING',
        statusMessage: value
          ? 'Paused. Parts already in progress can finish. Keep this tab open to continue here.'
          : 'Resuming upload…',
      }));
    },
    cancelUpload,
    reset: () => {
      stop();
      last.current = null;
      set(initial);
    },
  };
}
