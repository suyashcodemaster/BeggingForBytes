'use client';

import { Button } from '@/components/ui/button';
import Link from 'next/link';
import { useEffect, useRef } from 'react';
import type { ShareReceipt } from '@/hooks/useMultipartUpload';
import { formatBytes, formatTimestamp } from '@/lib/format';
import { ShareTools } from './ShareTools';
import { Digest } from './Digest';

export function ShareReadyCard({
  receipt,
  onSendAnother,
}: {
  receipt: ShareReceipt;
  onSendAnother: () => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, []);
  return (
    <section className="sheet border-border-strong">
      <header>
        <p className="kicker text-ok" role="status">
          Verified &amp; Ready
        </p>
        <h1 ref={title} tabIndex={-1} className="text-2xl font-semibold tracking-tight mt-1 break-all">
          {receipt.filename}
        </h1>
        <p className="text-sm text-ink-secondary mt-1">
          {formatBytes(receipt.sizeBytes)} · Expires {formatTimestamp(receipt.expiresAt)}
        </p>
      </header>
      <ShareTools share={receipt} />
      <p className="text-sm text-ink-secondary">
        Share only with people you trust. Anyone with this code can download the file. You can replace the
        code or revoke access from History.
      </p>
      <Digest value={receipt.sha256Hex} />
      <div className="flex flex-wrap gap-2 pt-4 border-t border-border-muted">
        <Button onClick={onSendAnother}>Send another file</Button>
        <Button asChild variant="outline">
          <Link href="/dashboard">View transfer history</Link>
        </Button>
      </div>
    </section>
  );
}
