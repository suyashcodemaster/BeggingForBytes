'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatBytes, formatBytesDecimal, formatTimestamp } from '@/lib/format';
import { Dialog } from './Dialog';
import { Digest } from './Digest';
import { ShareTools, type Share } from './ShareTools';

interface Quotas {
  usedBytes: number;
  reservedBytes: number;
  activeUploads: number;
  dailyUsedBytes: number;
  userStorageLimitBytes: number;
  userDailyLimitBytes: number;
  concurrentUploadLimit: number;
}

interface Item {
  id: string;
  filename: string;
  sizeBytes: number;
  effectiveStatus: string;
  sha256Hex: string | null;
  downloadCount: number;
  lastRedeemedAt: string | null;
  createdAt: string;
  uploadExpiresAt: string;
  expiresAt: string | null;
  revokeIncomplete: boolean;
  hasActiveCode: boolean;
}

function Usage({ quotas: q }: { quotas: Quotas }) {
  const active = q.usedBytes + q.reservedBytes;
  return (
    <section
      aria-label="Quota"
      className="grid sm:grid-cols-3 bg-surface border border-border-muted divide-y sm:divide-y-0 sm:divide-x divide-border-muted"
    >
      {(
        [
          ['Active storage', active, q.userStorageLimitBytes],
          ['Today’s uploads', q.dailyUsedBytes, q.userDailyLimitBytes],
          ['In progress', q.activeUploads, q.concurrentUploadLimit],
        ] as const
      ).map(([name, current, max]) => {
        const format = name === 'In progress' ? String : formatBytesDecimal;
        return (
          <div
            key={name}
            className="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1.5 py-2.5 px-3 sm:block sm:space-y-2 sm:p-4"
          >
            <p className="kicker">{name}</p>
            <p className="text-xs sm:text-sm font-mono tabular-nums">
              {format(current)} / {format(max)}
            </p>
            <progress aria-label={name} className="col-span-2 w-full h-1.5 block" value={current} max={max} />
          </div>
        );
      })}
    </section>
  );
}

const labels: Record<string, string> = {
  INITIATED: 'In progress',
  COMPLETING: 'Finalizing pending',
  ABORTING: 'Cancel pending',
  COMPLETED: 'Active',
  REVOKED: 'REVOKED',
  FAILED: 'Failed',
  EXPIRED: 'Expired',
  ABORTED: 'Canceled',
};

export function TransferHistoryList() {
  const [items, setItems] = useState<Item[]>([]);
  const [quotas, setQuotas] = useState<Quotas>();
  const [cursor, setCursor] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [selected, select] = useState<{ item: Item; share?: Share }>();
  const [replace, setReplace] = useState(false);
  const [notice, setNotice] = useState('');
  const version = useRef(0);

  const load = useCallback(
    async (after?: string) => {
      const request = ++version.current;
      setLoading(true);
      setError('');
      try {
        const res = await fetch('/api/transfers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ search, filter, cursor: after }),
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) throw new Error();
        const data = await res.json();
        if (request !== version.current) return;
        setItems((prev) => (after ? [...prev, ...data.transfers] : data.transfers));
        setQuotas(data.quotas);
        setCursor(data.nextCursor);
      } catch {
        if (request === version.current)
          setError('Could not refresh History. Check your connection or sign in again.');
      } finally {
        if (request === version.current) setLoading(false);
      }
    },
    [filter, search]
  );

  useEffect(() => {
    setLoading(true);
    const timer = setTimeout(() => load(), search ? 300 : 0);
    return () => {
      clearTimeout(timer);
      version.current++;
    };
  }, [load, search]);

  useEffect(() => {
    const end = Math.min(
      ...items.filter((t) => t.hasActiveCode && t.expiresAt).map((t) => Date.parse(t.expiresAt!))
    );
    if (!Number.isFinite(end)) return;
    const timer = setTimeout(
      () => {
        setItems((prev) =>
          prev.map((t) =>
            t.hasActiveCode && Date.parse(t.expiresAt!) <= Date.now()
              ? { ...t, effectiveStatus: 'EXPIRED', hasActiveCode: false }
              : t
          )
        );
      },
      Math.max(250, end - Date.now() + 100)
    );
    return () => clearTimeout(timer);
  }, [items]);

  function close() {
    if (busy) return;
    select(undefined);
    setReplace(false);
    setNotice('');
  }

  async function share(item: Item, oldCode?: string) {
    setBusy(item.id);
    setNotice('');
    setError('');
    try {
      const res = await fetch(`/api/transfers/${item.id}/code`, {
        method: oldCode ? 'POST' : 'GET',
        headers: oldCode ? { 'Content-Type': 'application/json' } : undefined,
        body: oldCode ? JSON.stringify({ currentCode: oldCode }) : undefined,
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      select({ item, share: data });
      setReplace(false);
      if (oldCode) setNotice('Code replaced. The old code and sharing link are disabled.');
    } catch {
      select(undefined);
      setReplace(false);
      setError('Could not confirm the current code. Reopen Share to check it.');
    } finally {
      setBusy('');
    }
  }

  async function revoke(item: Item) {
    setBusy(item.id);
    setError('');
    try {
      const res = await fetch(`/api/transfers/${item.id}/revoke`, {
        method: 'POST',
        signal: AbortSignal.timeout(40000),
      });
      const data = await res.json();
      if (data.error === 'REVOKE_INCOMPLETE') {
        setItems((prev) =>
          prev.map((t) =>
            t.id === item.id
              ? { ...t, hasActiveCode: false, effectiveStatus: 'REVOKED', revokeIncomplete: true }
              : t
          )
        );
        return;
      }
      if (!res.ok || !data.storageReclaimed) throw new Error();
      setItems((prev) =>
        prev.map((t) =>
          t.id === item.id
            ? { ...t, hasActiveCode: false, effectiveStatus: 'REVOKED', revokeIncomplete: false }
            : t
        )
      );
      await load();
    } catch {
      setError('Revocation unconfirmed. Refresh History and retry if the file is still available.');
    } finally {
      setBusy('');
      select(undefined);
    }
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-semibold tracking-tight">Transfer history</h1>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => load()} disabled={!!busy || loading}>
            Refresh
          </Button>
          <Button asChild>
            <Link href="/upload">Send a file</Link>
          </Button>
        </div>
      </header>
      {quotas && (
        <div className="space-y-2">
          <Usage quotas={quotas} />
          <p className="text-sm text-ink-secondary">
            Daily usage resets at midnight UTC. Canceling or revoking only frees active storage.
          </p>
        </div>
      )}
      <div className="grid min-[380px]:grid-cols-[minmax(0,1fr)_10rem] sm:grid-cols-[1fr_13rem] gap-2">
        <Input
          type="search"
          value={search}
          aria-label="Search filenames"
          maxLength={255}
          placeholder="Search filenames"
          onChange={(e) => setSearch(e.target.value)}
        />
        <select
          className="control"
          value={filter}
          aria-label="Filter by status"
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value="all">All transfers</option>
          <option value="active">Active shares</option>
          <option value="attention">Needs attention</option>
          <option value="ended">Ended</option>
        </select>
      </div>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      <p className="kicker" role="status">
        {loading
          ? 'Loading transfers…'
          : items.length
            ? `${items.length} shown${cursor ? ' · more available' : ''}`
            : error
              ? 'History unavailable'
              : search || filter !== 'all'
                ? 'No matching transfers'
                : 'No transfers yet'}
      </p>
      <ul aria-label="Transfers" aria-busy={loading} className="divide-y divide-border-muted bg-surface">
        {items.map((item) => {
          const pending = ['INITIATED', 'COMPLETING', 'ABORTING'].includes(item.effectiveStatus);
          const canRevoke = item.hasActiveCode || item.revokeIncomplete;
          const badge = item.revokeIncomplete ? 'REVOKE INCOMPLETE' : labels[item.effectiveStatus];
          const color = item.revokeIncomplete
            ? 'text-danger bg-danger-bg'
            : item.hasActiveCode
              ? 'text-ok bg-ok-bg'
              : pending
                ? 'text-warn bg-warn-bg'
                : 'text-ink-secondary bg-subtle';
          return (
            <li
              key={item.id}
              className="border-x border-border-muted first:border-t last:border-b p-4 space-y-2"
            >
              <div className="flex flex-col sm:flex-row gap-3 sm:items-center sm:justify-between">
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap gap-2 items-center">
                    <h2 className="font-semibold break-all">{item.filename}</h2>
                    <span className={`font-mono uppercase text-xs px-2 py-1 ${color}`}>{badge}</span>
                  </div>
                  <p className="text-sm text-ink-secondary">
                    {formatBytes(item.sizeBytes)} ·{' '}
                    {item.hasActiveCode || pending
                      ? 'Expires ' + formatTimestamp(item.expiresAt ?? item.uploadExpiresAt)
                      : 'Created ' + formatTimestamp(item.createdAt)}
                  </p>
                  {item.expiresAt && (
                    <p className="text-sm text-ink-secondary">
                      {item.downloadCount} {item.downloadCount === 1 ? 'redemption' : 'redemptions'}
                      {item.lastRedeemedAt && ' · Last redeemed ' + formatTimestamp(item.lastRedeemedAt)}
                    </p>
                  )}
                </div>
                <div className="flex gap-2 flex-wrap shrink-0">
                  {item.hasActiveCode && (
                    <Button variant="secondary" disabled={!!busy || loading} onClick={() => share(item)}>
                      Share
                    </Button>
                  )}
                  {pending && (
                    <Button asChild variant="outline">
                      <Link href="/upload">
                        {item.effectiveStatus === 'ABORTING' ? 'Retry cancel' : 'Resume'}
                      </Link>
                    </Button>
                  )}
                  {canRevoke && (
                    <Button
                      variant="destructive"
                      disabled={!!busy || loading}
                      onClick={() => (item.revokeIncomplete ? revoke(item) : select({ item }))}
                    >
                      {busy === item.id && item.revokeIncomplete
                        ? 'Revoking…'
                        : item.revokeIncomplete
                          ? 'Retry revoke'
                          : 'Revoke'}
                    </Button>
                  )}
                </div>
              </div>
              {item.revokeIncomplete && (
                <p role="alert" className="text-sm text-danger">
                  The code is disabled. Earlier download URLs may still work. Retry to confirm deletion.
                </p>
              )}
              {item.sha256Hex && item.expiresAt && (
                <details>
                  <summary className="text-sm leading-9 text-ink-secondary">File details</summary>
                  <p className="text-sm">
                    Created {formatTimestamp(item.createdAt)} · {item.sizeBytes.toLocaleString()} bytes
                  </p>
                  <Digest value={item.sha256Hex} />
                </details>
              )}
            </li>
          );
        })}
      </ul>
      {cursor && (
        <Button
          variant="outline"
          className="w-full"
          disabled={loading || !!busy}
          onClick={() => load(cursor)}
        >
          Load more
        </Button>
      )}

      {selected && (
        <Dialog title={selected.share ? 'Share this file' : 'Revoke this share?'} onClose={close}>
          <p className="font-medium break-all">{selected.item.filename}</p>
          {selected.share ? (
            <>
              <ShareTools key={selected.share.code} share={selected.share} />
              {notice && (
                <p role="status" className="text-sm text-ok">
                  {notice}
                </p>
              )}
              {!replace ? (
                <Button variant="outline" disabled={!!busy} onClick={() => setReplace(true)}>
                  Replace code
                </Button>
              ) : (
                <div className="space-y-3">
                  <p className="notice">
                    This disables the old code, link and QR. Previously issued download URLs still work until
                    expiry or revocation.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      disabled={!!busy}
                      onClick={() => share(selected.item, selected.share!.code)}
                    >
                      {busy ? 'Replacing…' : 'Confirm replacement'}
                    </Button>
                    <Button variant="outline" disabled={!!busy} onClick={() => setReplace(false)}>
                      Keep code
                    </Button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <p>
                This disables the code and deletes the stored file. Downloads already in progress may finish.
                You cannot undo this.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" disabled={!!busy} onClick={close}>
                  Keep sharing
                </Button>
                <Button variant="destructive" disabled={!!busy} onClick={() => revoke(selected.item)}>
                  {busy ? 'Revoking…' : 'Confirm revoke'}
                </Button>
              </div>
            </>
          )}
        </Dialog>
      )}
    </div>
  );
}
