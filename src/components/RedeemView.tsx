'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { formatBytes, formatTimestamp } from '@/lib/format';
import { readShareInput } from '@/lib/share-input';
import { VerifyDownload } from './VerifyDownload';

interface RedeemedTransfer {
  transferId: string;
  filename: string;
  sizeBytes: number;
  sha256Hex: string;
  expiresAt: string;
  downloadUrl: string;
}

export function RedeemView() {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<RedeemedTransfer>();
  const [expired, setExpired] = useState(false);
  const request = useRef<AbortController | null>(null);

  function change(value: string) {
    request.current?.abort();
    request.current = null;
    setLoading(false);
    setError('');
    setResult(undefined);
    setCode(value);
    setExpired(false);
  }

  useEffect(() => {
    const read = () => change(readShareInput(window.location.hash));
    read();
    window.addEventListener('hashchange', read);
    return () => {
      request.current?.abort();
      window.removeEventListener('hashchange', read);
    };
  }, []);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, Date.parse(result.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [result]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (request.current) return;
    const value = readShareInput(code);
    if (!/^[0-9A-TV-Z]{10}$/.test(value.replace(/[\s-]/g, ''))) {
      setError('Enter all 10 characters or paste a sharing link. Check for extra punctuation.');
      return;
    }
    const active = new AbortController();
    request.current = active;
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/shares/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: value }),
        signal: AbortSignal.any([active.signal, AbortSignal.timeout(30000)]),
      });
      if (res.status === 429) {
        const minutes = Math.ceil(Number(res.headers.get('Retry-After') ?? 600) / 60);
        throw new Error(`Too many attempts. Try again in about ${minutes} min.`);
      }
      if (res.status === 404)
        throw new Error(
          'This code is invalid, expired, replaced or revoked. Ask the sender for an active code.'
        );
      if (!res.ok) throw new Error('The service is unavailable. Try again shortly.');
      const data: RedeemedTransfer = await res.json();
      if (!active.signal.aborted) setResult(data);
    } catch (err) {
      if (!active.signal.aborted)
        setError(
          err instanceof Error && err.name === 'Error'
            ? err.message
            : 'Could not reach the server. Check your connection and try again.'
        );
    } finally {
      if (request.current === active) {
        request.current = null;
        setLoading(false);
      }
    }
  }

  return (
    <div className="space-y-5">
      <section className="sheet">
        <header>
          <p className="kicker">No account required</p>
          <h1 className="text-2xl font-semibold tracking-tight mt-1">Retrieve a file</h1>
        </header>
        <form onSubmit={handleSubmit} className="space-y-2">
          <label className="block text-sm text-ink-secondary" htmlFor="redeem-code-input">
            10-character code or sharing link
          </label>
          <div className="flex flex-col sm:flex-row gap-2">
            <Input
              id="redeem-code-input"
              value={code}
              onChange={(e) => change(e.target.value)}
              maxLength={2048}
              placeholder="ABCDE-FGHJK"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'retrieve-error' : undefined}
              className="font-mono text-lg uppercase tracking-wider"
            />
            <Button
              variant="secondary"
              size="lg"
              className="shrink-0"
              disabled={loading || !code.trim() || !!result}
            >
              {loading ? 'Checking…' : result ? 'Retrieved' : 'Retrieve'}
            </Button>
          </div>
        </form>
        {error && (
          <p id="retrieve-error" className="notice" role="alert">
            {error}
          </p>
        )}
      </section>
      {result && (
        <>
          <section className="sheet border-border-strong">
            <div role="status">
              <p className={expired ? 'kicker text-warn' : 'kicker text-ok'}>
                {expired ? 'Share expired' : 'Ready to download'}
              </p>
              <h2 className="text-xl font-semibold break-all mt-1">{result.filename}</h2>
              <p className="text-sm text-ink-secondary mt-1">
                {formatBytes(result.sizeBytes)} · {expired ? 'Expired' : 'Expires'}{' '}
                {formatTimestamp(result.expiresAt)}
              </p>
            </div>
            {!expired && (
              <Button asChild className="w-full">
                <a href={result.downloadUrl} rel="noreferrer noopener">
                  Download file
                </a>
              </Button>
            )}
            <p className="text-sm text-ink-secondary">
              Only open files from senders you trust. Files are not scanned for malware.
            </p>
          </section>
          <VerifyDownload key={result.transferId} {...result} />
        </>
      )}
    </div>
  );
}
