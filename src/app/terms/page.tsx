import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Terms of Service — BeggingForBytes (BFB)',
  description: 'Terms of use, temporary storage limits, and acceptable use rules for BeggingForBytes.',
};

export default function TermsPage() {
  return (
    <div className="max-w-2xl mx-auto px-4 py-8 sm:px-6 sm:py-12">
      <article className="bg-surface border border-border-muted rounded-[2px] p-6 sm:p-8 space-y-6">
        <header className="border-b border-border-muted pb-4 space-y-1">
          <p className="font-mono text-xs uppercase tracking-[0.12em] text-ink-secondary">
            BFB // Terms of Service
          </p>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-[-0.02em]">Terms of Service</h1>
          <p className="text-xs font-mono text-ink-secondary">Last updated: December 31, 2026</p>
        </header>

        <section className="space-y-2 text-sm text-ink-secondary">
          <h2 className="text-base font-semibold text-ink-primary">1. Temporary Service &amp; Limits</h2>
          <p>
            BeggingForBytes provides temporary, short-lived file sharing (1-hour or 24-hour expiration after upload
            verification). It is not a permanent archive or backup service. Current quotas are 500 MiB per file, 1.5 GB
            active storage per account, 3 GB per UTC day (not refunded on cancel or revoke), 2 concurrent uploads per
            account, and an 8 GB service-wide cap.
          </p>
        </section>

        <section className="space-y-2 text-sm text-ink-secondary">
          <h2 className="text-base font-semibold text-ink-primary">2. Acceptable Use</h2>
          <p>You agree to upload only content you have the legal right to distribute. Do not use the service to:</p>
          <ul className="list-disc pl-5 space-y-1">
            <li>Host or distribute malware, phishing material, or illegal content.</li>
            <li>Attempt to bypass quotas, brute-force sharing codes, or disrupt storage or API availability.</li>
            <li>Access another user&apos;s transfers or accounts without authorization.</li>
          </ul>
          <p>Abusive transfers or accounts may be revoked or removed without notice.</p>
        </section>

        <section className="space-y-2 text-sm text-ink-secondary">
          <h2 className="text-base font-semibold text-ink-primary">3. Integrity &amp; Revocation Boundaries</h2>
          <p>
            SHA-256 digests help recipients verify that downloaded bytes match what the sender uploaded; they do not
            verify the safety or origin of a file&apos;s contents. Files are not scanned for viruses. Revoking a share
            blocks new code redemptions immediately and deletes the stored object (stopping subsequent byte-range
            requests), though a single HTTP download stream already in progress at the moment of revocation may finish.
          </p>
        </section>

        <section className="space-y-2 text-sm text-ink-secondary">
          <h2 className="text-base font-semibold text-ink-primary">4. Disclaimer</h2>
          <p>
            BeggingForBytes is provided &ldquo;as is&rdquo; without warranties of availability, uptime, or fitness for a
            particular purpose. Keep local copies of anything important.
          </p>
        </section>

        <section className="space-y-2 text-sm text-ink-secondary">
          <h2 className="text-base font-semibold text-ink-primary">5. Contact &amp; Abuse Reports</h2>
          <p>
            For questions, takedown notices, or abuse reports, contact{' '}
            <a href="mailto:godofyou.cyber@gmail.com" className="underline text-ink-primary font-mono">
              godofyou.cyber@gmail.com
            </a>
            .
          </p>
        </section>

        <div className="pt-4 border-t border-border-muted flex flex-wrap gap-4 text-xs font-mono">
          <Link href="/" className="underline text-ink-secondary hover:text-ink-primary">
            Home
          </Link>
          <Link href="/privacy" className="underline text-ink-secondary hover:text-ink-primary">
            Privacy Policy
          </Link>
        </div>
      </article>
    </div>
  );
}
