'use client';

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

interface QrCodeModalProps {
  url: string;
  code: string;
  onClose: () => void;
}

export function QrCodeModal({ url, code, onClose }: QrCodeModalProps) {
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    QRCode.toString(url, {
      type: 'svg',
      margin: 2,
      width: 240,
      color: { dark: '#141412', light: '#FFFFFF' },
    })
      .then((markup) => {
        if (active) setSvg(markup);
      })
      .catch(() => {
        if (active) setError('Could not render QR code locally.');
      });
    return () => {
      active = false;
    };
  }, [url]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 bg-ink-primary/60 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-modal-title"
      onClick={onClose}
    >
      <div
        className="bg-surface border border-border-strong rounded-[2px] max-w-xs w-full p-6 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border-muted pb-3">
          <h2 id="qr-modal-title" className="text-sm font-mono uppercase tracking-wider text-ink-primary">
            Scan to retrieve
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[36px] min-w-[36px] border border-border-muted hover:border-border-strong rounded-[2px] text-sm cursor-pointer"
            aria-label="Close QR code dialog"
          >
            ✕
          </button>
        </div>

        <div className="flex justify-center bg-surface border border-border-muted p-3">
          {error ? (
            <p className="text-sm text-danger">{error}</p>
          ) : svg ? (
            <div className="w-[240px] h-[240px]" dangerouslySetInnerHTML={{ __html: svg }} />
          ) : (
            <div className="w-[240px] h-[240px] flex items-center justify-center font-mono text-xs text-ink-secondary">
              Generating...
            </div>
          )}
        </div>

        <div className="text-center space-y-1">
          <p className="font-mono text-xl font-semibold tracking-[0.12em] tabular-nums">{code}</p>
          <p className="text-xs text-ink-secondary">Rendered locally — zero third-party requests.</p>
        </div>
      </div>
    </div>
  );
}
