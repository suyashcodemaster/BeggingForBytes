'use client';

import { Button } from '@/components/ui/button';
import { useEffect, useState } from 'react';
import { Dialog } from './Dialog';

export function QrCodeModal({ url, code, onClose }: { url: string; code: string; onClose: () => void }) {
  const [svg, setSvg] = useState('');
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    import('qrcode')
      .then(({ default: qr }) =>
        qr.toString(url, {
          type: 'svg',
          margin: 4,
          width: 320,
          color: { dark: '#141412', light: '#FFFFFF' },
        })
      )
      .then((markup) => {
        if (active) setSvg(markup);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [url]);

  return (
    <Dialog title="Scan to retrieve" closeLabel="Close QR code dialog" onClose={onClose}>
      <div className="text-center space-y-3">
        {error ? (
          <p role="alert">QR unavailable. Share the code below.</p>
        ) : svg ? (
          <div
            role="img"
            aria-label="QR code for this share"
            className="mx-auto max-w-80 [&_svg]:w-full [&_svg]:h-auto"
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        ) : (
          <p role="status">Generating QR code…</p>
        )}
        <p className="font-mono text-xl tracking-wider font-semibold">{code}</p>
        <p className="text-sm text-ink-secondary">
          Anyone with this image can retrieve the file while the code is active.
        </p>
        {svg && (
          <Button asChild variant="secondary">
            <a download="BFB-share.svg" href={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)}>
              Save QR code
            </a>
          </Button>
        )}
      </div>
    </Dialog>
  );
}
