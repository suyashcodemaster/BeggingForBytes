import { MAX_SIGN_BATCH_SIZE } from './validation';

type Signed = { partNumber: number; url: string; expiresAt: string; contentLength: number };
type ApiFailure = {
  message?: string;
  error?: string;
  details?: {
    transferId?: string;
    missingParts?: number[];
    badParts?: { partNumber: number }[];
  };
};

export class UploadError extends Error {
  constructor(
    public status: number,
    public body: ApiFailure
  ) {
    super(
      status === 401
        ? 'Your session ended. Sign in and resume from Send.'
        : body.message || `Request failed (HTTP ${status}). Try again from Send.`
    );
  }
}

function backoff(n: number) {
  return new Promise((resolve) => setTimeout(resolve, 250 + Math.random() * Math.min(15_000, 1000 * 2 ** n)));
}

// One instance per attempt. Never reuse an old request, signed URL or cancellation flag.
export class UploadTransport {
  private stop = new AbortController();
  private active = new Set<XMLHttpRequest>();
  private waiters = new Set<() => void>();
  private signed = new Map<number, Signed>();
  private signing?: Promise<void>;
  private paused = false;
  private offline = !navigator.onLine;

  constructor(private onConnection: (offline: boolean) => void) {
    window.addEventListener('offline', this.disconnected, { signal: this.stop.signal });
    window.addEventListener('online', this.connected, { signal: this.stop.signal });
  }

  private disconnected = () => {
    this.offline = true;
    this.onConnection(true);
    for (const xhr of this.active) xhr.abort();
  };

  private connected = () => {
    this.offline = false;
    this.onConnection(false);
    this.wake();
  };

  pause(value: boolean) {
    this.paused = value;
    if (!value) this.wake();
  }

  private wake() {
    for (const resume of this.waiters) resume();
    this.waiters.clear();
  }

  close() {
    this.stop.abort();
    for (const xhr of this.active) xhr.abort();
    this.wake();
  }

  async ready() {
    this.stop.signal.throwIfAborted();
    while (this.offline || this.paused) {
      this.onConnection(this.offline);
      await new Promise<void>((resolve) => this.waiters.add(resolve));
      this.stop.signal.throwIfAborted();
    }
  }

  async json<T>(path: string, payload?: object): Promise<T> {
    for (let attempt = 0; ;) {
      await this.ready();
      try {
        const res = await fetch(path, {
          method: payload ? 'POST' : 'GET',
          headers: payload ? { 'Content-Type': 'application/json' } : undefined,
          body: payload && JSON.stringify(payload),
          signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(45_000)]),
        });
        if (!res.ok) throw new UploadError(res.status, await res.json().catch(() => ({})));
        return (await res.json()) as T;
      } catch (error) {
        this.stop.signal.throwIfAborted();
        if (this.offline) continue;
        if (error instanceof UploadError && error.status < 500) throw error;
        if (++attempt >= 3) {
          if (error instanceof UploadError) throw error;
          throw new Error('The server did not respond. Check your connection, then retry or check History.');
        }
        await backoff(attempt);
      }
    }
  }

  private async sign(id: string, partNumber: number, queue: number[]) {
    const fresh = (n: number) => {
      const cached = this.signed.get(n);
      return cached && Date.parse(cached.expiresAt) > Date.now() + 60_000;
    };
    while (this.signing) await this.signing;
    if (!fresh(partNumber)) {
      const partNumbers = [partNumber, ...queue].filter((n) => !fresh(n)).slice(0, MAX_SIGN_BATCH_SIZE);
      this.signing = this.json<{ urls: Signed[] }>(`/api/uploads/${id}/parts/sign`, { partNumbers })
        .then(({ urls }) => {
          for (const u of urls) this.signed.set(u.partNumber, u);
        })
        .finally(() => {
          this.signing = undefined;
        });
      await this.signing;
    }
    return this.signed.get(partNumber);
  }

  private send(url: string, blob: Blob, progress: (bytes: number) => void) {
    return new Promise<{ status: number; etag: string }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      // A slow but moving part may take several minutes over a shared mobile connection.
      let stalled = setTimeout(() => xhr.abort(), 120_000);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => {
        clearTimeout(stalled);
        stalled = setTimeout(() => xhr.abort(), 120_000);
        progress(e.loaded);
      };
      xhr.onloadend = () => {
        clearTimeout(stalled);
        this.active.delete(xhr);
        if (this.stop.signal.aborted) return reject(this.stop.signal.reason);
        resolve({
          status: xhr.status,
          etag: (xhr.getResponseHeader('ETag') ?? '').replaceAll('"', '').toLowerCase(),
        });
      };
      this.active.add(xhr);
      xhr.send(blob);
    });
  }

  async upload(
    id: string,
    number: number,
    queue: number[],
    blob: Blob,
    md5: string,
    progress: (loaded: number, retries: number) => void
  ) {
    for (let attempt = 0; ;) {
      await this.ready();
      const entry = await this.sign(id, number, queue);
      if (!entry || entry.contentLength !== blob.size)
        throw new Error('Upload size changed. Resume with the original file.');
      await this.ready();
      progress(0, attempt);
      const { status, etag } = await this.send(entry.url, blob, (bytes) => progress(bytes, attempt));
      if (status === 200 && (!etag || etag === md5)) return;
      progress(0, attempt);
      if (this.offline) continue;
      if (status === 403 || status === 0) this.signed.delete(number);
      if (++attempt > 6 || (status >= 400 && status < 500 && ![403, 408, 425, 429].includes(status))) {
        throw new Error(`Part ${number} could not be saved. Retry to continue from verified parts.`);
      }
      if (attempt !== 1 || (status && status !== 403)) await backoff(attempt);
    }
  }
}
