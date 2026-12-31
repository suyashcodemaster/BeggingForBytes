'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { formatBytes, formatBytesDecimal, formatTimestamp } from '@/lib/format';
import { QrCodeModal } from './QrCodeModal';

interface QuotaSummary {
  usedBytes: number;
  reservedBytes: number;
  activeUploads: number;
  dailyUsedBytes: number;
  userStorageLimitBytes: number;
  userDailyLimitBytes: number;
  concurrentUploadLimit: number;
}

interface TransferItem {
  id: string;
  filename: string;
  sizeBytes: number;
  totalParts: number;
  status: string;
  effectiveStatus: string;
  expiryHours: number;
  sha256Hex: string | null;
  downloadCount: number;
  lastRedeemedAt: string | null;
  createdAt: string;
  uploadExpiresAt: string;
  completedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  abortedAt: string | null;
  storageReclaimed: boolean;
  revokeIncomplete: boolean;
  hasActiveCode: boolean;
}

function statusBadge(item: TransferItem): { label: string; className: string } {
  if (item.revokeIncomplete) {
    return { label: 'REVOKE INCOMPLETE', className: 'bg-danger-bg text-danger border border-danger/30' };
  }
  switch (item.effectiveStatus) {
    case 'COMPLETED':
      return { label: 'ACTIVE', className: 'bg-ok-bg text-ok' };
    case 'INITIATED':
      return { label: 'IN PROGRESS', className: 'bg-warn-bg text-warn' };
    case 'COMPLETING':
      return { label: 'FINALIZING PENDING', className: 'bg-warn-bg text-warn' };
    case 'ABORTING':
      return { label: 'ABORTING', className: 'bg-warn-bg text-warn' };
    case 'REVOKED':
      return { label: 'REVOKED', className: 'bg-danger-bg text-danger' };
    case 'EXPIRED':
      return { label: 'EXPIRED', className: 'bg-subtle text-ink-secondary' };
    case 'ABORTED':
      return { label: 'ABORTED', className: 'bg-subtle text-ink-secondary' };
    case 'FAILED':
      return { label: 'FAILED', className: 'bg-danger-bg text-danger' };
    default:
      return { label: item.effectiveStatus, className: 'bg-subtle text-ink-secondary' };
  }
}

export function TransferHistoryList() {
  const [quotas, setQuotas] = useState<QuotaSummary | null>(null);
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [loadingCodeId, setLoadingCodeId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [qrState, setQrState] = useState<{ url: string; code: string } | null>(null);

  const loadData = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch('/api/transfers');
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.message || `Failed to load history (HTTP ${res.status}).`);
      }
      setQuotas(json.quotas);
      setTransfers(json.transfers ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load transfers.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  async function fetchShareCode(id: string): Promise<{ code: string; sharePath: string } | null> {
    setLoadingCodeId(id);
    setError(null);
    try {
      const res = await fetch(`/api/transfers/${id}/code`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.message || 'Could not retrieve sharing code.');
      }
      return { code: json.code, sharePath: json.sharePath };
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to retrieve code.');
      return null;
    } finally {
      setLoadingCodeId(null);
    }
  }

  async function handleCopyCode(id: string, kind: 'code' | 'link') {
    const data = await fetchShareCode(id);
    if (!data) return;
    const text = kind === 'code' ? data.code : `${window.location.origin}${data.sharePath}`;
    try {
      await navigator.clipboard.writeText(text);
      const key = `${id}:${kind}`;
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      setError(`Code: ${data.code} (clipboard blocked)`);
    }
  }

  async function handleShowQr(id: string) {
    const data = await fetchShareCode(id);
    if (!data) return;
    setQrState({ url: `${window.location.origin}${data.sharePath}`, code: data.code });
  }

  async function handleRevoke(id: string) {
    setRevokingId(id);
    setError(null);
    try {
      const res = await fetch(`/api/transfers/${id}/revoke`, { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (json.error === 'REVOKE_INCOMPLETE') {
          // Strict non-optimistic state: show "Revoke incomplete" with retry button!
          setTransfers((prev) =>
            prev.map((t) =>
              t.id === id
                ? {
                    ...t,
                    status: 'REVOKED',
                    effectiveStatus: 'REVOKED',
                    hasActiveCode: false,
                    storageReclaimed: false,
                    revokeIncomplete: true,
                  }
                : t
            )
          );
          setError(
            'Revoke incomplete: access code was revoked, but storage deletion was not confirmed. Click Retry revoke.'
          );
          return;
        }
        throw new Error(json.message || `Revoke failed (HTTP ${res.status}).`);
      }

      // Refresh both list and quota ledger strictly after server confirms deletion
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Revoke failed.');
    } finally {
      setRevokingId(null);
    }
  }

  const activeStorageBytes = quotas ? quotas.usedBytes + quotas.reservedBytes : 0;
  const activePct = quotas
    ? Math.min(100, Math.round((activeStorageBytes / quotas.userStorageLimitBytes) * 100))
    : 0;
  const dailyPct = quotas
    ? Math.min(100, Math.round((quotas.dailyUsedBytes / quotas.userDailyLimitBytes) * 100))
    : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-mono text-xs uppercase tracking-[0.12em] text-ink-secondary">
            BFB // Transfer History
          </p>
          <h1 className="text-2xl font-semibold tracking-[-0.02em] mt-0.5">Your transfers &amp; quota</h1>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={loadData}
            className="min-h-[40px] px-3.5 border border-border-muted hover:border-border-strong bg-surface rounded-[2px] text-sm font-medium cursor-pointer"
          >
            Refresh
          </button>
          <Link
            href="/upload"
            className="min-h-[40px] px-4 inline-flex items-center bg-accent hover:bg-accent-hover text-white rounded-[2px] text-sm font-medium"
          >
            Send a file
          </Link>
        </div>
      </div>

      {quotas && (
        <section className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="bg-surface border border-border-muted rounded-[2px] p-4 space-y-2">
            <p className="font-mono text-[11px] uppercase tracking-wider text-ink-secondary">
              Active storage
            </p>
            <p className="font-mono text-sm tabular-nums text-ink-primary">
              {formatBytesDecimal(activeStorageBytes)} / {formatBytesDecimal(quotas.userStorageLimitBytes)}
            </p>
            <div className="h-1.5 bg-subtle overflow-hidden">
              <div className="h-full bg-ink-primary" style={{ width: `${activePct}%` }} />
            </div>
          </div>

          <div className="bg-surface border border-border-muted rounded-[2px] p-4 space-y-2">
            <p className="font-mono text-[11px] uppercase tracking-wider text-ink-secondary">
              Daily upload budget (UTC)
            </p>
            <p className="font-mono text-sm tabular-nums text-ink-primary">
              {formatBytesDecimal(quotas.dailyUsedBytes)} / {formatBytesDecimal(quotas.userDailyLimitBytes)}
            </p>
            <div className="h-1.5 bg-subtle overflow-hidden">
              <div className="h-full bg-accent" style={{ width: `${dailyPct}%` }} />
            </div>
          </div>

          <div className="bg-surface border border-border-muted rounded-[2px] p-4 space-y-2">
            <p className="font-mono text-[11px] uppercase tracking-wider text-ink-secondary">
              Concurrent uploads
            </p>
            <p className="font-mono text-sm tabular-nums text-ink-primary">
              {quotas.activeUploads} / {quotas.concurrentUploadLimit}
            </p>
            <p className="text-xs text-ink-secondary">Daily budget is not refunded on cancel or revoke.</p>
          </div>
        </section>
      )}

      {error && (
        <div
          role="alert"
          className="p-3.5 bg-danger-bg border border-danger/30 rounded-[2px] text-sm text-danger"
        >
          {error}
        </div>
      )}

      {loading ? (
        <div className="bg-surface border border-border-muted rounded-[2px] p-6 font-mono text-sm text-ink-secondary">
          Loading transfers...
        </div>
      ) : transfers.length === 0 ? (
        <div className="bg-surface border border-border-muted rounded-[2px] p-8 text-center space-y-3">
          <p className="text-ink-primary font-medium">No transfers yet.</p>
          <p className="text-sm text-ink-secondary">Start a verified multipart upload to generate a sharing code.</p>
          <Link
            href="/upload"
            className="min-h-[44px] px-5 inline-flex items-center bg-accent hover:bg-accent-hover text-white rounded-[2px] text-sm font-medium"
          >
            Send your first file
          </Link>
        </div>
      ) : (
        <>
          {/* Desktop table */}
          <div className="hidden md:block bg-surface border border-border-muted rounded-[2px] overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-subtle border-b border-border-muted font-mono text-[11px] uppercase tracking-wider text-ink-secondary">
                  <th className="py-2.5 px-4">File</th>
                  <th className="py-2.5 px-3">Size</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Redemptions</th>
                  <th className="py-2.5 px-3">Expires</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-muted text-sm">
                {transfers.map((item) => {
                  const badge = statusBadge(item);
                  const isRevoking = revokingId === item.id;
                  const canRevoke = item.effectiveStatus === 'COMPLETED' || item.revokeIncomplete;
                  const canResume =
                    (item.status === 'INITIATED' || item.status === 'COMPLETING') &&
                    item.effectiveStatus !== 'EXPIRED';
                  return (
                    <tr key={item.id}>
                      <td className="py-3 px-4 max-w-[240px]">
                        <p className="font-medium text-ink-primary truncate" title={item.filename}>
                          {item.filename}
                        </p>
                        <p className="text-[11px] font-mono text-ink-secondary tabular-nums">
                          {formatTimestamp(item.createdAt)}
                        </p>
                      </td>
                      <td className="py-3 px-3 font-mono text-xs tabular-nums whitespace-nowrap">
                        {formatBytes(item.sizeBytes)}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <span className={`px-2 py-0.5 font-mono text-[11px] rounded-[2px] ${badge.className}`}>
                          {badge.label}
                        </span>
                      </td>
                      <td className="py-3 px-3 font-mono text-xs tabular-nums">{item.downloadCount}</td>
                      <td className="py-3 px-3 font-mono text-xs tabular-nums text-ink-secondary whitespace-nowrap">
                        {formatTimestamp(item.expiresAt ?? item.uploadExpiresAt)}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {item.hasActiveCode && (
                            <>
                              <button
                                type="button"
                                disabled={loadingCodeId === item.id}
                                onClick={() => handleCopyCode(item.id, 'code')}
                                className="min-h-[32px] px-2.5 border border-border-muted hover:border-border-strong rounded-[2px] text-xs font-medium cursor-pointer"
                              >
                                {copiedKey === `${item.id}:code` ? 'Copied' : 'Code'}
                              </button>
                              <button
                                type="button"
                                disabled={loadingCodeId === item.id}
                                onClick={() => handleCopyCode(item.id, 'link')}
                                className="min-h-[32px] px-2.5 border border-border-muted hover:border-border-strong rounded-[2px] text-xs font-medium cursor-pointer"
                              >
                                {copiedKey === `${item.id}:link` ? 'Copied' : 'Link'}
                              </button>
                              <button
                                type="button"
                                disabled={loadingCodeId === item.id}
                                onClick={() => handleShowQr(item.id)}
                                className="min-h-[32px] px-2.5 border border-border-muted hover:border-border-strong rounded-[2px] text-xs font-medium cursor-pointer"
                              >
                                QR
                              </button>
                            </>
                          )}
                          {canResume && (
                            <Link
                              href="/upload"
                              className="min-h-[32px] px-2.5 inline-flex items-center border border-border-strong rounded-[2px] text-xs font-medium"
                            >
                              Resume
                            </Link>
                          )}
                          {canRevoke && (
                            <button
                              type="button"
                              disabled={isRevoking}
                              onClick={() => handleRevoke(item.id)}
                              className="min-h-[32px] px-2.5 border border-danger/40 text-danger hover:bg-danger-bg disabled:opacity-50 rounded-[2px] text-xs font-medium cursor-pointer"
                            >
                              {isRevoking
                                ? 'Revoking...'
                                : item.revokeIncomplete
                                  ? 'Retry revoke'
                                  : 'Revoke'}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile cards */}
          <ul className="md:hidden space-y-3">
            {transfers.map((item) => {
              const badge = statusBadge(item);
              const isRevoking = revokingId === item.id;
              const canRevoke = item.effectiveStatus === 'COMPLETED' || item.revokeIncomplete;
              const canResume =
                (item.status === 'INITIATED' || item.status === 'COMPLETING') &&
                item.effectiveStatus !== 'EXPIRED';
              return (
                <li
                  key={item.id}
                  className="bg-surface border border-border-muted rounded-[2px] p-4 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className="font-medium text-sm break-all">{item.filename}</p>
                    <span className={`px-2 py-0.5 font-mono text-[10px] rounded-[2px] shrink-0 ${badge.className}`}>
                      {badge.label}
                    </span>
                  </div>
                  <dl className="grid grid-cols-2 gap-2 text-xs font-mono tabular-nums text-ink-secondary">
                    <div>
                      <dt className="uppercase">Size</dt>
                      <dd className="text-ink-primary">{formatBytes(item.sizeBytes)}</dd>
                    </div>
                    <div>
                      <dt className="uppercase">Redemptions</dt>
                      <dd className="text-ink-primary">{item.downloadCount}</dd>
                    </div>
                    <div>
                      <dt className="uppercase">Created</dt>
                      <dd className="text-ink-primary">{formatTimestamp(item.createdAt)}</dd>
                    </div>
                    <div>
                      <dt className="uppercase">Expires</dt>
                      <dd className="text-ink-primary">{formatTimestamp(item.expiresAt ?? item.uploadExpiresAt)}</dd>
                    </div>
                  </dl>
                  <div className="flex flex-wrap gap-2 pt-1">
                    {item.hasActiveCode && (
                      <>
                        <button
                          type="button"
                          disabled={loadingCodeId === item.id}
                          onClick={() => handleCopyCode(item.id, 'code')}
                          className="min-h-[40px] px-3 border border-border-muted rounded-[2px] text-xs font-medium cursor-pointer"
                        >
                          {copiedKey === `${item.id}:code` ? 'Copied' : 'Copy code'}
                        </button>
                        <button
                          type="button"
                          disabled={loadingCodeId === item.id}
                          onClick={() => handleCopyCode(item.id, 'link')}
                          className="min-h-[40px] px-3 border border-border-muted rounded-[2px] text-xs font-medium cursor-pointer"
                        >
                          {copiedKey === `${item.id}:link` ? 'Copied' : 'Copy link'}
                        </button>
                        <button
                          type="button"
                          disabled={loadingCodeId === item.id}
                          onClick={() => handleShowQr(item.id)}
                          className="min-h-[40px] px-3 border border-border-muted rounded-[2px] text-xs font-medium cursor-pointer"
                        >
                          QR
                        </button>
                      </>
                    )}
                    {canResume && (
                      <Link
                        href="/upload"
                        className="min-h-[40px] px-3 inline-flex items-center border border-border-strong rounded-[2px] text-xs font-medium"
                      >
                        Resume
                      </Link>
                    )}
                    {canRevoke && (
                      <button
                        type="button"
                        disabled={isRevoking}
                        onClick={() => handleRevoke(item.id)}
                        className="min-h-[40px] px-3 border border-danger/40 text-danger hover:bg-danger-bg disabled:opacity-50 rounded-[2px] text-xs font-medium cursor-pointer"
                      >
                        {isRevoking
                          ? 'Revoking...'
                          : item.revokeIncomplete
                            ? 'Retry revoke'
                            : 'Revoke'}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}

      {qrState && (
        <QrCodeModal url={qrState.url} code={qrState.code} onClose={() => setQrState(null)} />
      )}
    </div>
  );
}
