'use client';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useState, useEffect, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { signIn, useSession } from '@/lib/auth-client';
import { signInErrorMessage } from '@/lib/auth-errors';

interface LoginFormProps {
  hasGoogleOAuth: boolean;
}

function LoginFormInner({ hasGoogleOAuth }: LoginFormProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: session, isPending, error: sessionError } = useSession();
  const [activeProvider, setActiveProvider] = useState<'github' | 'google' | null>(null);
  const [startError, setStartError] = useState<string | null>(null);

  const canonicalUrl = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '');
  const errorCode = sessionError ? 'service_unavailable' : searchParams.get('error');
  const error = startError ?? (errorCode && signInErrorMessage(errorCode));

  // If opened via an immutable Vercel deployment URL instead of the registered
  // production origin, hop to the canonical origin BEFORE starting OAuth so
  // the CSRF state cookie and OAuth callback URL share the exact same host.
  useEffect(() => {
    if (typeof window === 'undefined' || !canonicalUrl) return;
    try {
      const target = new URL(canonicalUrl);
      if (
        window.location.hostname.endsWith('.vercel.app') &&
        target.hostname.endsWith('.vercel.app') &&
        window.location.origin !== target.origin
      ) {
        window.location.replace(`${target.origin}/login${window.location.search}`);
      }
    } catch {
      // ignore malformed env URL
    }
  }, [canonicalUrl]);

  useEffect(() => {
    if (!isPending && session && !sessionError) {
      router.replace('/upload');
    }
  }, [isPending, session, sessionError, router]);

  useEffect(() => {
    // Back from the provider can restore the page with both buttons disabled.
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) setActiveProvider(null);
    }
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  async function handleOAuth(provider: 'github' | 'google') {
    setStartError(null);
    setActiveProvider(provider);
    try {
      const res = await signIn.social({
        provider,
        callbackURL: '/upload',
        errorCallbackURL: '/login',
      });
      if (res.error || !res.data?.url) {
        const code = res.error?.status === 503 ? 'service_unavailable' : res.error?.code;
        setStartError(signInErrorMessage(code));
        setActiveProvider(null);
      }
    } catch {
      setStartError(signInErrorMessage());
      setActiveProvider(null);
    }
  }

  const busy = activeProvider !== null || isPending;

  return (
    <div className="max-w-md mx-auto px-4 py-6 sm:px-6 sm:py-16">
      <div className="sheet sm:p-8">
        <div className="space-y-2 border-b border-border-muted pb-4">
          <h1 className="text-2xl font-semibold tracking-[-0.02em]">Sign in to send files</h1>
          <p className="text-sm text-ink-secondary">
            Sign in to manage your transfers. You can receive a file with just a code.
          </p>
        </div>

        {!activeProvider && error && (
          <Alert variant="destructive">
            <AlertTitle>Sign-in didn’t finish</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="space-y-2.5">
          <Button
            type="button"
            onClick={() => handleOAuth('github')}
            disabled={busy}
            variant="secondary"
            className="w-full"
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" className="w-4 h-4 fill-current shrink-0">
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
            </svg>
            <span>{activeProvider === 'github' ? 'Redirecting to GitHub...' : 'Continue with GitHub'}</span>
          </Button>

          {hasGoogleOAuth && (
            <Button
              type="button"
              onClick={() => handleOAuth('google')}
              disabled={busy}
              variant="outline"
              className="w-full border-input hover:bg-subtle"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24" className="w-4 h-4 shrink-0">
                <path
                  fill="#4285F4"
                  d="M23.52 12.27c0-.85-.08-1.68-.22-2.48H12v4.69h6.46a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.58-5.15 3.58-8.83Z"
                />
                <path
                  fill="#34A853"
                  d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.87-3c-1.07.72-2.44 1.15-4.06 1.15-3.13 0-5.78-2.11-6.73-4.96H1.28v3.11A12 12 0 0 0 12 24Z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.27 14.28A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.37-2.28V6.61H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.39l3.99-3.11Z"
                />
                <path
                  fill="#EA4335"
                  d="M12 4.77c1.76 0 3.34.6 4.58 1.79l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.61l3.99 3.11c.95-2.85 3.6-4.95 6.73-4.95Z"
                />
              </svg>
              <span>{activeProvider === 'google' ? 'Redirecting to Google...' : 'Continue with Google'}</span>
            </Button>
          )}
        </div>

        <p className="text-xs text-ink-secondary">
          We never see your password. On a shared device, sign out when you’re done.
        </p>
      </div>
    </div>
  );
}

export function LoginForm({ hasGoogleOAuth }: LoginFormProps) {
  return (
    <Suspense
      fallback={
        <div className="max-w-md mx-auto px-4 py-6 sm:px-6 sm:py-16">
          <div className="bg-surface border border-border-muted rounded-[2px] p-6 sm:p-8 text-sm text-ink-secondary font-mono">
            Loading sign-in...
          </div>
        </div>
      }
    >
      <LoginFormInner hasGoogleOAuth={hasGoogleOAuth} />
    </Suspense>
  );
}
