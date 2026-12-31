import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Privacy Policy — BeggingForBytes (BFB)',
  description: 'What data BeggingForBytes collects, how files and codes are handled, and how long data is retained.',
};

export default function PrivacyPage() {
  return (
    <div className="max-w-2xl mx-auto px-4 py-8 sm:px-6 sm:py-12">
      <article className="bg-surface border border-border-muted rounded-[2px] p-6 sm:p-8 space-y-6">
        <header className="border-b border-border-muted pb-4 space-y-1">
          <p className="font-mono text-xs uppercase tracking-[0.12em] text-ink-secondary">
            BFB // Privacy Policy
          </p>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-[-0.02em]">Privacy Policy</h1>
          <p className="text-xs font-mono text-ink-secondary">Last updated: December 31, 2026</p>
        </header>

        <section className="space-y-2 text-sm text-ink-secondary">
          <h2 className="text-base font-semibold text-ink-primary">1. Information We Collect</h2>
          <ul className="list-disc pl-5 space-y-1">
            <li>
              <strong className="text-ink-primary">Sender accounts (GitHub or Google OAuth):</strong> name, email
              address, optional profile image URL, OAuth provider IDs, scopes and tokens, and database-backed session metadata (token
              record, expiration, IP address, and user agent when available). No passwords are collected or stored.
            </li>
            <li>
              <strong className="text-ink-primary">Recipients:</strong> no account is required to redeem a sharing code.
              To limit brute-force guessing on <code className="font-mono">/api/shares/redeem</code>, client IP
              addresses are converted to a keyed HMAC hash inside 10-minute UTC rate-limit buckets rather than stored in
              plaintext.
            </li>
            <li>
              <strong className="text-ink-primary">Transfers:</strong> sanitized filename, file size, last-modified
              timestamp, head/middle/tail SHA-256 fingerprint, full-file SHA-256 digest, transfer status, redemption
              count, encrypted sharing code ciphertext (while active), and the uploaded file bytes in private object
              storage.
            </li>
          </ul>
        </section>

        <section className="space-y-2 text-sm text-ink-secondary">
          <h2 className="text-base font-semibold text-ink-primary">2. How Data Is Used &amp; Protected</h2>
          <p>
            Data is used solely to authenticate senders, enforce storage and rate quotas, verify multipart upload
            integrity, deliver temporary file downloads via presigned URLs, and display a sender&apos;s own transfer
            history. Sharing links place the code after <code className="font-mono">#</code> so browsers do not send it
            in HTTP request logs or referrer headers. Lookup uses HMAC-SHA256. Active codes are encrypted with AES-256-GCM. Download verification runs on the recipient’s device.
          </p>
          <p>
            Files are <strong className="text-ink-primary">not</strong> end-to-end encrypted and are not scanned for
            malware. Direct presigned downloads set <code className="font-mono">Content-Disposition: attachment</code>,{' '}
            <code className="font-mono">Content-Type: application/octet-stream</code>, and{' '}
            <code className="font-mono">Cache-Control: private, no-store</code>, and do not include an{' '}
            <code className="font-mono">X-Content-Type-Options: nosniff</code> header.
          </p>
        </section>

        <section className="space-y-2 text-sm text-ink-secondary">
          <h2 className="text-base font-semibold text-ink-primary">3. Retention &amp; Deletion</h2>
          <ul className="list-disc pl-5 space-y-1">
            <li>Codes expire after 1 or 24 hours. Revoking or replacing a code disables it. Earlier download URLs can still work until expiry or storage deletion.</li>
            <li>Encrypted sharing codes are wiped from the database immediately upon revocation or expiry sweep.</li>
            <li>
              Objects are deleted immediately when revoked (with retry if storage fails), opportunistically during new
              upload starts, by a daily cleanup job (<code className="font-mono">03:00 UTC</code>), and by bucket
              lifecycle rules (1 day for incomplete multipart uploads, 2 days for objects).
            </li>
            <li>Expired rate-limit buckets are pruned during cleanup runs. Transfer history and account metadata remain in the database after file deletion.</li>
          </ul>
        </section>

        <section className="space-y-2 text-sm text-ink-secondary">
          <h2 className="text-base font-semibold text-ink-primary">4. Cookies &amp; Third-Party Services</h2>
          <p>
            BeggingForBytes uses only essential HTTP-only cookies for authentication and OAuth CSRF state — no
            advertising or third-party analytics trackers. Infrastructure providers are Vercel (hosting and API), Neon
            (Postgres database), Cloudflare R2 (private object storage), and GitHub / Google (OAuth authentication when
            you choose to sign in).
          </p>
        </section>

        <section className="space-y-2 text-sm text-ink-secondary">
          <h2 className="text-base font-semibold text-ink-primary">5. Data Requests &amp; Contact</h2>
          <p>
            You can revoke active shares anytime from{' '}
            <Link href="/dashboard" className="underline text-ink-primary">
              Transfer History
            </Link>
            . To request deletion of your account or ask privacy questions, email{' '}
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
          <Link href="/terms" className="underline text-ink-secondary hover:text-ink-primary">
            Terms of Service
          </Link>
        </div>
      </article>
    </div>
  );
}
