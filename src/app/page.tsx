import { Button } from '@/components/ui/button';
import Link from 'next/link';
import { HomeRetrieveForm } from '@/components/HomeRetrieveForm';

export default function HomePage() {
  return (
    <div className="max-w-2xl mx-auto px-4 sm:px-6 py-7 sm:py-14">
      <section className="border-t-2 border-ink-primary">
        <div className="flex items-center justify-between py-3 border-b border-border-muted">
          <span className="kicker">Temporary file sharing</span>
          <span
            aria-hidden="true"
            className="h-5 w-20 bg-[repeating-linear-gradient(90deg,var(--ink-primary)_0_2px,transparent_2px_4px,var(--ink-primary)_4px_5px,transparent_5px_7px,var(--ink-primary)_7px_11px,transparent_11px_14px)]"
          />
        </div>
        <h1 className="text-[clamp(2.35rem,8.6vw,4.5rem)] leading-[1.02] font-semibold tracking-[-0.055em] mt-6">
          Send a file.
          <br />
          <span className="text-accent">Share a code.</span>
        </h1>
        <p className="mt-4 text-ink-secondary text-base sm:text-lg max-w-[31rem]">
          Send up to 500 MiB. Resume if your connection drops. Your recipient needs only the code to download
          the file.
        </p>
        <div className="flex flex-wrap gap-2 my-6">
          <Button asChild className="min-h-12 px-5 gap-4 text-base">
            <Link href="/upload">
              Send a file <span aria-hidden="true">↗</span>
            </Link>
          </Button>
          <Button asChild variant="ghost" className="min-h-12">
            <Link href="/dashboard">View history</Link>
          </Button>
        </div>
      </section>
      <section className="sheet border-border-strong">
        <h2 className="text-xl tracking-tight font-semibold">Have a code?</h2>
        <HomeRetrieveForm />
      </section>
      <dl className="grid grid-cols-2 border-y border-border-muted mt-6 py-4 text-sm gap-5">
        <div>
          <dt className="kicker">Access</dt>
          <dd className="mt-1">Expires in 1 or 24 hours. Revoke earlier from History.</dd>
        </div>
        <div>
          <dt className="kicker">Integrity</dt>
          <dd className="mt-1">Check the downloaded copy on your device with SHA-256.</dd>
        </div>
      </dl>
    </div>
  );
}
