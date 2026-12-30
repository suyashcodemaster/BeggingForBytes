import Link from 'next/link';

export default function SharePage() {
  return (
    <div className="max-w-2xl mx-auto px-4 py-8 sm:px-6 sm:py-12">
      <div className="bg-surface border border-border-muted rounded-[2px] p-6 space-y-4">
        <p className="font-mono text-xs uppercase tracking-[0.12em] text-ink-secondary">
          BFB // Retrieve Transfer
        </p>
        <h1 className="text-2xl font-semibold tracking-[-0.02em]">Redeem a sharing code</h1>
        <p className="text-sm text-ink-secondary">
          Code redemption, SHA-256 verification commands, and presigned R2 downloads are wired in Phase 4.
        </p>
        <Link
          href="/"
          className="min-h-[44px] px-4 inline-flex items-center border border-border-muted hover:border-border-strong rounded-[2px] text-sm font-medium"
        >
          Back home
        </Link>
      </div>
    </div>
  );
}
