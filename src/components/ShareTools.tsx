'use client';

import { Button } from '@/components/ui/button';
import { useEffect, useState } from 'react';
import { QrCodeModal } from './QrCodeModal';

export type Share = { code: string; sharePath: string; expiresAt: string };

export function ShareTools({ share }: { share: Share }) {
  const [message, setMessage] = useState('');
  const [qr, showQR] = useState(false);
  const [expired, setExpired] = useState(false);
  const [canShare, setCanShare] = useState(false);
  const url = (typeof window !== 'undefined' ? window.location.origin : '') + share.sharePath;
  useEffect(() => {
    setCanShare(typeof navigator.share === 'function');
    const timer = setTimeout(() => setExpired(true), Math.max(0, Date.parse(share.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [share.expiresAt]);

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage(label + ' copied.');
    } catch {
      setMessage('Clipboard unavailable. Select the code or link to copy it manually.');
    }
  }

  async function send() {
    try {
      await navigator.share({ title: 'BeggingForBytes', url });
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError'))
        setMessage('Sharing failed. Copy the link instead.');
    }
  }

  if (expired)
    return (
      <p className="notice" role="status">
        This code has expired.
      </p>
    );
  return (
    <div className="bg-canvas text-center border border-border-muted p-3 sm:p-5 space-y-3">
      <p className="kicker">Sharing code</p>
      <p className="receipt-code select-all">{share.code}</p>
      <p className="font-mono text-xs text-ink-secondary break-all select-all">{url}</p>
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center sm:justify-center">
        <Button variant="secondary" onClick={() => copy(url, 'Link')}>
          Copy link
        </Button>
        <Button variant="outline" onClick={() => copy(share.code, 'Code')}>
          Copy code
        </Button>
        <Button
          variant="outline"
          className={canShare ? undefined : 'col-span-2'}
          onClick={() => showQR(true)}
        >
          Show QR
        </Button>
        {canShare && (
          <Button variant="outline" onClick={send}>
            Share…
          </Button>
        )}
      </div>
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      {qr && <QrCodeModal url={url} code={share.code} onClose={() => showQR(false)} />}
    </div>
  );
}
