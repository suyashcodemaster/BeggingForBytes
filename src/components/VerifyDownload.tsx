'use client';

import { Button } from '@/components/ui/button';
import { useEffect, useRef, useState } from 'react';
import { HashWorkerClient } from '@/lib/hash-client';
import { formatBytes } from '@/lib/format';
import { Digest } from './Digest';

export function VerifyDownload({ sha256Hex, sizeBytes }: { sha256Hex: string; sizeBytes: number }) {
  const current = useRef<HashWorkerClient | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  useEffect(
    () => () => {
      current.current?.terminate();
      current.current = null;
    },
    []
  );

  async function verify(file: File) {
    current.current?.terminate();
    current.current = null;
    setResult(undefined);
    setProgress(null);
    if (file.size !== sizeBytes) {
      setResult({
        ok: false,
        message: `Size mismatch. Expected ${formatBytes(sizeBytes)}, selected ${formatBytes(file.size)}. Try downloading again.`,
      });
      return;
    }
    let worker: HashWorkerClient | null = null;
    try {
      worker = new HashWorkerClient();
      current.current = worker;
      setProgress(0);
      const hash = await worker.hashFileSha256(file, (bytes) => setProgress(bytes));
      if (current.current !== worker) return;
      const ok = hash === sha256Hex;
      setResult({
        ok,
        message: ok
          ? 'File verified. The size and SHA-256 match the sender’s file.'
          : 'Checksum mismatch. Do not open this copy. Download again or contact the sender.',
      });
    } catch {
      if (current.current === worker)
        setResult({
          ok: false,
          message: 'Unable to read this file. Choose it again or use the digest below.',
        });
    } finally {
      worker?.terminate();
      if (current.current === worker) {
        current.current = null;
        setProgress(null);
      }
    }
  }

  return (
    <section className="sheet">
      <div>
        <h2 className="text-xl font-semibold tracking-tight">Verify the download</h2>
        <p className="mt-1 text-ink-secondary text-sm">
          Choose your saved copy. The check runs on this device and sends no file data.
        </p>
      </div>
      <Button asChild variant="outline">
        <label className="cursor-pointer">
          Choose downloaded file
          <input
            className="sr-only"
            type="file"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) verify(file);
            }}
          />
        </label>
      </Button>
      {progress !== null && (
        <progress aria-label="Verifying download" className="block w-full" max={sizeBytes} value={progress} />
      )}
      {result && (
        <p role="status" className={result.ok ? 'bg-ok-bg text-ok p-3' : 'bg-danger-bg text-danger p-3'}>
          {result.message}
        </p>
      )}
      <Digest value={sha256Hex} />
      <details className="text-sm">
        <summary className="font-medium leading-10">Verify in a terminal</summary>
        <p>
          Name a copy <code>FILE</code> in an empty folder. Run the command there and compare the digest
          above.
        </p>
        <dl className="space-y-2 mt-3">
          {[
            ['macOS', 'shasum -a 256 "./FILE"'],
            ['Linux', 'sha256sum "./FILE"'],
            ['PowerShell', "Get-FileHash -Algorithm SHA256 -LiteralPath './FILE'"],
          ].map(([label, command]) => (
            <div key={label}>
              <dt className="kicker">{label}</dt>
              <dd>
                <code className="select-all">{command}</code>
              </dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}
