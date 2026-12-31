'use client';

type PendingEntry = {
  resolve: (value: string) => void;
  reject: (reason: Error) => void;
  onProgress?: (hashedBytes: number, totalBytes: number) => void;
};

type WorkerResponse =
  | { id: number; type: 'result'; result: string }
  | { id: number; type: 'progress'; hashedBytes: number; totalBytes: number }
  | { id: number; type: 'error'; error: string };

export class HashWorkerClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, PendingEntry>();

  constructor() {
    this.worker = new Worker(new URL('../workers/hash.worker.ts', import.meta.url));
    this.worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      if (msg.type === 'progress') {
        entry.onProgress?.(msg.hashedBytes, msg.totalBytes);
      } else if (msg.type === 'result') {
        this.pending.delete(msg.id);
        entry.resolve(msg.result);
      } else if (msg.type === 'error') {
        this.pending.delete(msg.id);
        entry.reject(new Error(msg.error));
      }
    });
    this.worker.addEventListener('error', (event) => {
      const err = new Error(event.message || 'Hash worker crashed.');
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
    });
  }

  private call(payload: Record<string, unknown>, onProgress?: (h: number, t: number) => void): Promise<string> {
    const id = this.nextId++;
    return new Promise<string>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ id, ...payload });
    });
  }

  fingerprint(file: File): Promise<string> {
    return this.call({ type: 'fingerprint', file });
  }

  hashPartMd5(blob: Blob): Promise<string> {
    return this.call({ type: 'hashPartMd5', blob });
  }

  hashFileSha256(
    file: File,
    onProgress?: (hashedBytes: number, totalBytes: number) => void
  ): Promise<string> {
    return this.call({ type: 'hashFileSha256', file }, onProgress);
  }

  terminate() {
    for (const [, entry] of this.pending) {
      entry.reject(new Error('Hash worker terminated.'));
    }
    this.pending.clear();
    this.worker.terminate();
  }
}
