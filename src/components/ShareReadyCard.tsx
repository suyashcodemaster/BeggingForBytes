'use client';

import { useState } from 'react';
import Link from 'next/link';
import type { ShareReceipt } from '@/hooks/useMultipartUpload';
import { formatBytes, formatTimestamp } from '@/lib/format';
import { QrCodeModal } from './QrCodeModal';

interface ShareReadyCardProps {
  receipt: ShareReceipt;
  onSendAnother: () => void;
}

export function ShareReadyCard({ receipt, onSendAnother }: ShareReadyCardProps) {
  const [copiedField, setCopiedField] = useState<'code' | 'link' | 'sha' | null>(null);
  const [showQr, setShowQr] = useState(false);

  const shareUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}${receipt.sharePath}`
      : `${process.env.NEXT_PUBLIC_APP_URL || ''}${receipt.sharePath}`;

  async function copy(field: 'code' | 'link' | 'sha', text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 2000);
    } catch {
      // clipboard blocked
    }
  }

  return (
    <div className="bg-surface border border-border-strong rounded-[2px] p-5 sm:p-7 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-muted pb-4">
        <div>
          <p className="font-mono text-xs uppercase tracking-[0.12em] text-ok">
            Verified &amp; Ready
          </p>
          <h2 className="text-xl font-semibold tracking-[-0.01em] mt-1">{receipt.filename}</h2>
          <p className="text-xs font-mono tabular-nums text-ink-secondary mt-0.5">
            {formatBytes(receipt.sizeBytes)} · Expires {formatTimestamp(receipt.expiresAt)}
          </p>
        </div>
        <span className="px-2.5 py-1 bg-ok-bg text-ok font-mono text-xs font-medium rounded-[2px]">
          COMPLETED
        </span>
      </div>

      <div className="bg-subtle border border-border-muted rounded-[2px] p-4 sm:p-5 text-center space-y-2">
        <p className="font-mono text-xs uppercase tracking-wider text-ink-secondary">Sharing code</p>
        <p className="font-mono text-[28px] sm:text-[36px] font-semibold tracking-[0.12em] tabular-nums text-ink-primary select-all">
          {receipt.code}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
          <button
            type="button"
            onClick={() => copy('code', receipt.code)}
            className="min-h-[44px] px-4 bg-ink-primary text-canvas hover:bg-ink-primary/85 text-sm font-medium rounded-[2px] cursor-pointer"
          >
            {copiedField === 'code' ? 'Code copied' : 'Copy code'}
          </button>
          <button
            type="button"
            onClick={() => copy('link', shareUrl)}
            className="min-h-[44px] px-4 border border-border-strong hover:bg-surface text-sm font-medium rounded-[2px] cursor-pointer"
          >
            {copiedField === 'link' ? 'Link copied' : 'Copy fragment link'}
          </button>
          <button
            type="button"
            onClick={() => setShowQr(true)}
            className="min-h-[44px] px-4 border border-border-muted hover:border-border-strong bg-surface text-sm font-medium rounded-[2px] cursor-pointer"
          >
            Show QR
          </button>
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-xs uppercase tracking-wider text-ink-secondary">
            SHA-256 Digest
          </span>
          <button
            type="button"
            onClick={() => copy('sha', receipt.sha256Hex)}
            className="text-xs font-mono underline text-ink-secondary hover:text-ink-primary cursor-pointer"
          >
            {copiedField === 'sha' ? 'Copied' : 'Copy digest'}
          </button>
        </div>
        <p className="font-mono text-xs break-all bg-canvas border border-border-muted p-2.5 rounded-[2px] tabular-nums select-all">
          {receipt.sha256Hex}
        </p>
      </div>

      <p className="text-xs text-ink-secondary">
        Share links place the code after <code className="font-mono">#</code> so it stays out of HTTP request logs and
        referrers. You can re-copy this code or revoke access anytime from Transfer History.
      </p>

      <div className="flex flex-wrap gap-3 pt-2 border-t border-border-muted">
        <button
          type="button"
          onClick={onSendAnother}
          className="min-h-[44px] px-5 bg-accent hover:bg-accent-hover text-white font-medium text-sm rounded-[2px] cursor-pointer"
        >
          Send another file
        </button>
        <Link
          href="/dashboard"
          className="min-h-[44px] px-4 inline-flex items-center border border-border-muted hover:border-border-strong text-sm font-medium rounded-[2px]"
        >
          View transfer history
        </Link>
      </div>

      {showQr && <QrCodeModal url={shareUrl} code={receipt.code} onClose={() => setShowQr(false)} />}
    </div>
  );
}
