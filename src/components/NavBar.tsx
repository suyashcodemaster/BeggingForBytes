'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { signOut, useSession } from '@/lib/auth-client';
import { useState } from 'react';

export function NavBar() {
  const pathname = usePathname();
  const router = useRouter();
  const { data: session, isPending } = useSession();
  const [signingOut, setSigningOut] = useState(false);

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await signOut();
      router.push('/');
      router.refresh();
    } finally {
      setSigningOut(false);
    }
  }

  const navLink = (href: string, label: string) => {
    const active = pathname === href;
    return (
      <Link
        href={href}
        className={`min-h-[44px] px-2.5 inline-flex items-center text-sm font-medium border-b-2 transition-colors ${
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
    <header className="sticky top-0 z-30 h-14 bg-canvas/95 backdrop-blur-xs border-b border-border-muted">
      <div className="max-w-4xl mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-3">
        <Link
          href="/"
          className="font-mono font-semibold text-sm tracking-tight text-ink-primary inline-flex items-center gap-2 shrink-0 min-h-[44px]"
        >
          <span className="inline-block w-2 h-2 bg-accent" aria-hidden="true" />
          <span>BFB // 24H</span>
        </Link>

        <nav className="flex items-center gap-1 sm:gap-2 overflow-x-auto" aria-label="Primary">
          {navLink('/upload', 'Send')}
          {navLink('/s', 'Retrieve')}
          {session && navLink('/dashboard', 'History')}
          {isPending ? (
            <span className="px-2.5 text-xs font-mono text-ink-secondary">...</span>
          ) : session ? (
            <button
              type="button"
              onClick={handleSignOut}
              disabled={signingOut}
              className="min-h-[44px] px-3 text-sm font-medium text-ink-secondary hover:text-ink-primary disabled:opacity-50 cursor-pointer"
            >
              {signingOut ? 'Signing out...' : 'Sign out'}
            </button>
          ) : (
            <Link
              href="/login"
              className="min-h-[36px] px-3 inline-flex items-center text-sm font-medium border border-border-strong rounded-[2px] text-ink-primary hover:bg-ink-primary hover:text-canvas transition-colors"
            >
              Sign in
            </Link>
          )}
        </nav>
      </div>
    </header>
  );
}
