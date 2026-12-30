import Link from 'next/link';
import { HomeRetrieveForm } from '@/components/HomeRetrieveForm';

export default function HomePage() {
  return (
    <div className="max-w-2xl mx-auto px-4 py-8 sm:px-6 sm:py-14 space-y-8">
      <section className="space-y-4">
        <p className="font-mono text-xs uppercase tracking-[0.12em] text-ink-secondary">
          BeggingForBytes // Dispatch Slip
        </p>
        <h1 className="text-3xl sm:text-4xl font-semibold tracking-[-0.02em] leading-tight text-ink-primary">
          Temporary file transfers that survive bad networks.
        </h1>
        <p className="text-ink-secondary text-[15px] max-w-prose">
          Upload files up to <span className="font-mono tabular-nums text-ink-primary">500 MiB</span> directly in{' '}
          <span className="font-mono tabular-nums text-ink-primary">8 MiB</span> resumable chunks, verify end-to-end
          integrity with MD5 part ETags and SHA-256, hand off a 10-character code that expires in{' '}
          <span className="font-mono text-ink-primary">1h</span> or{' '}
          <span className="font-mono text-ink-primary">24h</span>, and revoke access immediately.
        </p>
      </section>

      <section className="grid grid-cols-1 gap-4">
        <div className="bg-surface border border-border-muted rounded-[2px] p-5 sm:p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-border-muted pb-3">
            <h2 className="text-lg font-semibold tracking-[-0.01em]">Send a file</h2>
            <span className="font-mono text-xs text-ink-secondary uppercase">Sign-in required</span>
          </div>
          <p className="text-sm text-ink-secondary">
            Resume interrupted uploads after reloads or drops without re-sending verified parts. Receive a code, fragment
            link, and QR code only after server-side integrity verification completes.
          </p>
          <div className="flex flex-wrap gap-3">
            <Link
              href="/upload"
              className="min-h-[44px] px-5 inline-flex items-center justify-center bg-accent hover:bg-accent-hover text-white font-medium text-sm rounded-[2px] transition-colors"
            >
              Send a file
            </Link>
            <Link
              href="/dashboard"
              className="min-h-[44px] px-4 inline-flex items-center justify-center border border-border-muted hover:border-border-strong text-ink-primary font-medium text-sm rounded-[2px] transition-colors"
            >
              View transfer history
            </Link>
          </div>
        </div>

        <div className="bg-surface border border-border-muted rounded-[2px] p-5 sm:p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-border-muted pb-3">
            <h2 className="text-lg font-semibold tracking-[-0.01em]">Retrieve by code</h2>
            <span className="font-mono text-xs text-ink-secondary uppercase">Public</span>
          </div>
          <HomeRetrieveForm />
        </div>
      </section>

      <section className="border-t border-border-muted pt-6">
        <dl className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs font-mono tabular-nums">
          <div>
            <dt className="text-ink-secondary uppercase">Max file</dt>
            <dd className="text-ink-primary font-medium mt-0.5">500 MiB</dd>
          </div>
          <div>
            <dt className="text-ink-secondary uppercase">Part size</dt>
            <dd className="text-ink-primary font-medium mt-0.5">8 MiB (63 max)</dd>
          </div>
          <div>
            <dt className="text-ink-secondary uppercase">Share TTL</dt>
            <dd className="text-ink-primary font-medium mt-0.5">1 h or 24 h</dd>
          </div>
          <div>
            <dt className="text-ink-secondary uppercase">User quota</dt>
            <dd className="text-ink-primary font-medium mt-0.5">1.5 GB / 3 GB day</dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
