'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatBytes, formatTimestamp } from '@/lib/format';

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
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RedeemedTransfer | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<'mac' | 'linux' | 'win' | 'sha' | null>(null);

  const readHash = useCallback(() => {
    if (typeof window === 'undefined') return;
    const raw = window.location.hash.replace(/^#/, '');
    if (raw) {
      try {
        setCode(decodeURIComponent(raw).toUpperCase());
      } catch {
        setCode(raw.toUpperCase());
      }
    }
  }, []);

  useEffect(() => {
    readHash();
    window.addEventListener('hashchange', readHash);
    return () => window.removeEventListener('hashchange', readHash);
  }, [readHash]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = code.trim();
    if (!trimmed) return;
    setLoading(true);
    setError(null);
    setResult(null);

    try {
      const res = await fetch('/api/shares/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: trimmed }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 429) {
          const retryAfter = res.headers.get('Retry-After');
          setError(
            retryAfter
              ? `Too many attempts. Please wait ${retryAfter} seconds and try again.`
              : json.message || 'Too many attempts. Please wait before trying again.'
          );
        } else {
          setError(json.message || 'This code is invalid, expired, or has been revoked.');
        }
        return;
      }
      setResult(json as RedeemedTransfer);
    } catch {
      setError('Could not reach the server. Please check your connection and try again.');
    } finally {
      setLoading(false);
    }
  }

  async function copyText(id: 'mac' | 'linux' | 'win' | 'sha', value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedCmd(id);
      setTimeout(() => setCopiedCmd((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      // clipboard blocked
    }
  }

  const safeCmdName = (result?.filename ?? 'file.bin').replace(/["`$\\]/g, '_');
  const cmdMac = `shasum -a 256 "${safeCmdName}"`;
  const cmdLinux = `sha256sum "${safeCmdName}"`;
  const cmdWin = `Get-FileHash -Algorithm SHA256 "${safeCmdName}"`;

  return (
    <div className="space-y-6">
      <section className="bg-surface border border-border-muted rounded-[2px] p-5 sm:p-6 space-y-4">
        <div className="border-b border-border-muted pb-3">
          <p className="font-mono text-xs uppercase tracking-[0.12em] text-ink-secondary">
            BFB // Retrieve Transfer
          </p>
          <h1 className="text-2xl font-semibold tracking-[-0.02em] mt-1">Redeem a sharing code</h1>
          <p className="text-sm text-ink-secondary mt-1">
            No sign-in required. Enter the 10-character code (hyphens, spaces, and letter case are ignored).
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <label
            htmlFor="redeem-code-input"
            className="block text-xs font-mono uppercase tracking-wider text-ink-secondary"
          >
            Sharing code
          </label>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              id="redeem-code-input"
              type="text"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="ABCDE-FGHJK"
              autoComplete="off"
              spellCheck={false}
              className="flex-1 min-h-[48px] px-3.5 bg-canvas border border-border-strong rounded-[2px] font-mono text-lg uppercase tracking-[0.1em] tabular-nums text-ink-primary placeholder:text-ink-secondary/50"
            />
            <button
              type="submit"
              disabled={loading || !code.trim()}
              className="min-h-[48px] px-6 bg-ink-primary hover:bg-ink-primary/85 disabled:opacity-50 text-canvas font-medium text-sm rounded-[2px] transition-colors cursor-pointer shrink-0"
            >
              {loading ? 'Checking...' : 'Retrieve'}
            </button>
          </div>
        </form>

        {error && (
          <div
            role="alert"
            className="p-3.5 bg-danger-bg border border-danger/30 rounded-[2px] text-sm text-danger"
          >
            {error}
          </div>
        )}
      </section>

      {result && (
        <section className="bg-surface border border-border-strong rounded-[2px] p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border-muted pb-4">
            <div className="min-w-0">
              <p className="font-mono text-xs uppercase tracking-[0.12em] text-ok">Ready to download</p>
              <h2 className="text-xl font-semibold break-all mt-1">{result.filename}</h2>
              <p className="text-xs font-mono tabular-nums text-ink-secondary mt-0.5">
                {formatBytes(result.sizeBytes)} · Link expires {formatTimestamp(result.expiresAt)}
              </p>
            </div>
            <a
              href={result.downloadUrl}
              rel="noreferrer noopener"
              className="min-h-[44px] px-5 inline-flex items-center justify-center bg-accent hover:bg-accent-hover text-white font-medium text-sm rounded-[2px] transition-colors shrink-0"
            >
              Download file
            </a>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs uppercase tracking-wider text-ink-secondary">
                Expected SHA-256 Digest
              </span>
              <button
                type="button"
                onClick={() => copyText('sha', result.sha256Hex)}
                className="text-xs font-mono underline text-ink-secondary hover:text-ink-primary cursor-pointer"
              >
                {copiedCmd === 'sha' ? 'Copied' : 'Copy digest'}
              </button>
            </div>
            <p className="font-mono text-xs break-all bg-canvas border border-border-muted p-2.5 rounded-[2px] tabular-nums select-all">
              {result.sha256Hex}
            </p>
          </div>

          <div className="space-y-2">
            <p className="font-mono text-xs uppercase tracking-wider text-ink-secondary">
              Verify after downloading
            </p>
            {(
              [
                ['mac', 'macOS', cmdMac],
                ['linux', 'Linux', cmdLinux],
                ['win', 'Windows (PowerShell)', cmdWin],
              ] as const
            ).map(([id, label, cmd]) => (
              <div
                key={id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-canvas border border-border-muted rounded-[2px] px-3 py-2"
              >
                <div className="min-w-0">
                  <span className="text-[11px] font-mono uppercase text-ink-secondary block">{label}</span>
                  <code className="text-xs font-mono break-all text-ink-primary">{cmd}</code>
                </div>
                <button
                  type="button"
                  onClick={() => copyText(id, cmd)}
                  className="min-h-[32px] px-2.5 border border-border-muted hover:border-border-strong bg-surface rounded-[2px] text-xs font-mono shrink-0 cursor-pointer"
                >
                  {copiedCmd === id ? 'Copied' : 'Copy'}
                </button>
              </div>
            ))}
          </div>

          <p className="text-xs text-ink-secondary border-t border-border-muted pt-3">
            This file downloads directly from private storage as an attachment (
            <code className="font-mono">application/octet-stream</code>). Direct presigned downloads do not include an{' '}
            <code className="font-mono">X-Content-Type-Options: nosniff</code> header; confirm the SHA-256 matches
            before opening sensitive binaries.
          </p>
        </section>
      )}
    </div>
  );
}
