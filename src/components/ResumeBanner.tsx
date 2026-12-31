'use client';

import { Button } from '@/components/ui/button';
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatBytes, formatTimestamp } from '@/lib/format';

interface ActiveTransferItem {
  id: string;
  filename: string;
  sizeBytes: number;
  totalParts: number;
  status: string;
  effectiveStatus: string;
  uploadExpiresAt: string;
  uploadedPartsCount: number | null;
  uploadMissing: boolean;
}

interface ResumeBannerProps {
  disabled: boolean;
  onResume: (transferId: string, file: File) => void;
  onRefreshKey: number;
}

export function ResumeBanner({ disabled, onResume, onRefreshKey }: ResumeBannerProps) {
  const [items, setItems] = useState<ActiveTransferItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [cancelingId, setCancelingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const version = useRef(0);
  const loadActive = useCallback(async () => {
    const request = ++version.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/transfers?pending=1', { signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error();
      const data = await res.json();
      // Fix 4: include both INITIATED and COMPLETING rows that haven't expired yet
      const activeRaw = (data.transfers ?? []).filter(
        (t: { status: string; effectiveStatus: string }) =>
          t.status === 'ABORTING' ||
          ((t.status === 'INITIATED' || t.status === 'COMPLETING') && t.effectiveStatus !== 'EXPIRED')
      );

      // Fetch live server ListParts counts (max 2 active uploads per user)
      const enriched: ActiveTransferItem[] = await Promise.all(
        activeRaw.map(async (t: ActiveTransferItem) => {
          if (t.status === 'ABORTING') return t;
          try {
            const pRes = await fetch(`/api/uploads/${t.id}/parts`, { signal: AbortSignal.timeout(20000) });
            if (pRes.ok) {
              const pData = await pRes.json();
              return {
                ...t,
                uploadedPartsCount: (pData.uploadedParts ?? []).length,
                uploadMissing: Boolean(pData.uploadMissing),
              };
            }
          } catch {
            // fallback without count
          }
          return { ...t, uploadedPartsCount: null, uploadMissing: false };
        })
      );
      if (request === version.current) setItems(enriched);
    } catch {
      if (request === version.current) setError('Could not check active uploads.');
    } finally {
      if (request === version.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadActive();
    return () => {
      version.current++;
    };
  }, [loadActive, onRefreshKey]);

  async function handleCancel(id: string) {
    setCancelingId(id);
    setError(null);
    const abort = async () => {
      const res = await fetch(`/api/uploads/${id}/abort`, {
        method: 'POST',
        signal: AbortSignal.timeout(30000),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.message || `Cancel failed (HTTP ${res.status}).`);
      }
      setItems((prev) => prev.filter((item) => item.id !== id));
    };
    try {
      if (navigator.locks) {
        await navigator.locks.request(`relay-upload:${id}`, { ifAvailable: true }, async (lock) => {
          if (!lock) throw new Error('Cancel from the tab currently uploading this file.');
          await abort();
        });
      } else {
        await abort();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel upload.');
    } finally {
      setCancelingId(null);
    }
  }

  if (loading || disabled) return null;
  if (!items.length)
    return (
      error && (
        <div className="notice" role="alert">
          {error}{' '}
          <Button variant="ghost" className="underline" onClick={loadActive}>
            Try again
          </Button>
        </div>
      )
    );

  return (
    <section
      aria-label="Incomplete uploads"
      className="bg-warn-bg border border-warn/40 rounded-[2px] p-4 sm:p-5 space-y-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-mono uppercase tracking-wider text-warn font-semibold">
            Incomplete upload{items.length === 1 ? '' : 's'} ({items.length})
          </h2>
          <p className="text-xs text-ink-secondary mt-0.5">
            Re-select the exact original file to resume. Every committed part is MD5-verified against storage
            before being skipped.
          </p>
        </div>
      </div>

      {error && (
        <p role="alert" className="text-xs text-danger font-medium">
          {error}
        </p>
      )}

      <ul className="space-y-3">
        {items.map((item) => {
          const isCanceling = cancelingId === item.id;
          return (
            <li
              key={item.id}
              className="bg-surface border border-border-muted rounded-[2px] p-3.5 sm:p-4 space-y-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-medium text-sm text-ink-primary break-all">{item.filename}</p>
                  <p className="text-xs font-mono tabular-nums text-ink-secondary mt-0.5">
                    {formatBytes(item.sizeBytes)} ·{' '}
                    {item.status === 'ABORTING'
                      ? 'Waiting for storage'
                      : item.uploadMissing
                        ? 'Pending final verification'
                        : item.uploadedPartsCount !== null
                          ? `${item.uploadedPartsCount} / ${item.totalParts} parts uploaded`
                          : `${item.totalParts} parts`}
                    {' · '}Expires {formatTimestamp(item.uploadExpiresAt)}
                  </p>
                </div>
                <span className="px-2 py-0.5 bg-subtle border border-border-muted font-mono text-[11px] uppercase rounded-[2px] shrink-0">
                  {item.status === 'ABORTING'
                    ? 'CANCEL PENDING'
                    : item.status === 'COMPLETING'
                      ? 'FINALIZING PENDING'
                      : 'IN PROGRESS'}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {item.status !== 'ABORTING' && (
                  <label
                    className={`min-h-[40px] px-3.5 inline-flex items-center justify-center rounded-[2px] text-xs font-medium transition-colors ${
                      disabled || isCanceling
                        ? 'bg-subtle text-ink-secondary cursor-not-allowed'
                        : 'bg-ink-primary text-canvas hover:bg-ink-primary/85 cursor-pointer'
                    }`}
                  >
                    <span>Re-select file &amp; resume</span>
                    <input
                      type="file"
                      className="sr-only"
                      disabled={disabled || isCanceling}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (f) onResume(item.id, f);
                      }}
                    />
                  </label>
                )}

                <Button
                  variant="destructive"
                  type="button"
                  disabled={disabled || isCanceling}
                  onClick={() => handleCancel(item.id)}
                >
                  {isCanceling
                    ? 'Canceling...'
                    : item.status === 'ABORTING'
                      ? 'Retry cancel'
                      : 'Cancel upload'}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
