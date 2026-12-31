'use client';

import { Button } from '@/components/ui/button';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { signOut, useSession } from '@/lib/auth-client';
import { useState } from 'react';

export function NavBar() {
  const pathname = usePathname();
  const router = useRouter();
  const { data: session, isPending } = useSession();
  const [failed, setFailed] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  async function handleSignOut() {
    setSigningOut(true);
    try {
      setFailed(false);
      const result = await signOut();
      if (result.error) throw new Error();
      router.push('/');
      router.refresh();
    } catch {
      setFailed(true);
    } finally {
      setSigningOut(false);
    }
  }

  const navLink = (href: string, label: string) => {
    const active = pathname === href;
    return (
      <Link
        href={href}
        aria-current={active ? 'page' : undefined}
        className={`min-h-[44px] px-1 sm:px-2.5 inline-flex items-center text-[13px] sm:text-sm font-medium border-b-2 transition-colors ${
          active
            ? 'border-ink-primary text-ink-primary'
            : 'border-transparent text-ink-secondary hover:text-ink-primary'
        }`}
      >
        {label}
      </Link>
    );
  };

  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:z-50 focus:bg-card focus:p-3"
        onClick={(event) => {
          // The receiver's share code lives in the URL fragment.
          event.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-30 h-14 bg-canvas border-b border-border-muted">
        <div className="max-w-4xl mx-auto h-full px-2 min-[380px]:px-4 sm:px-6 flex items-center justify-between gap-1">
          <Link
            href="/"
            aria-label="BeggingForBytes home"
            className="font-mono font-semibold text-sm tracking-tight text-ink-primary inline-flex items-center gap-2 shrink-0 min-h-[44px]"
          >
            <span aria-hidden="true" className="grid place-items-center size-6 border-2 border-ink-primary">
              <span className="size-3 bg-accent" />
            </span>
            <span className="hidden sm:inline">BeggingForBytes</span>
            <span className="hidden min-[355px]:inline sm:hidden">BFB</span>
          </Link>

          <nav className="flex items-center gap-1 sm:gap-2 whitespace-nowrap" aria-label="Primary">
            {navLink('/upload', 'Send')}
            {navLink('/s', 'Retrieve')}
            {session && navLink('/dashboard', 'History')}
            {isPending ? (
              <span className="px-2.5 text-xs font-mono text-ink-secondary">...</span>
            ) : session ? (
              <Button
                type="button"
                onClick={handleSignOut}
                disabled={signingOut}
                variant="ghost"
                className="px-1 sm:px-3 text-[13px] sm:text-sm font-medium text-ink-secondary hover:text-ink-primary disabled:opacity-50 cursor-pointer"
              >
                {signingOut ? 'Signing out...' : 'Sign out'}
              </Button>
            ) : (
              <Link
                href="/login"
                className="min-h-11 px-2 sm:px-3 inline-flex items-center text-[13px] sm:text-sm font-medium border border-border-strong rounded-[2px] text-ink-primary hover:bg-ink-primary hover:text-canvas transition-colors"
              >
                Sign in
              </Link>
            )}
          </nav>
        </div>
        {failed && (
          <p className="notice text-center" role="alert">
            Could not sign out. Check your connection and retry.
          </p>
        )}
      </header>
    </>
  );
}
