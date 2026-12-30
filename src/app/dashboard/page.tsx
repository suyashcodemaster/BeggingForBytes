import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { getAuth } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export default async function DashboardPage() {
  const session = await getAuth().api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 sm:px-6 sm:py-12 space-y-6">
      <div className="bg-surface border border-border-muted rounded-[2px] p-6 space-y-3">
        <p className="font-mono text-xs uppercase tracking-[0.12em] text-ink-secondary">
          BFB // Transfer History
        </p>
        <h1 className="text-2xl font-semibold tracking-[-0.02em]">Account Dashboard</h1>
        <p className="text-sm text-ink-secondary">
          Authenticated as <span className="font-mono text-ink-primary">{session.user.email}</span>. Transfer history,
          quota meters, code re-copy, and revocation will be connected in Phase 4.
        </p>
        <div className="pt-2">
          <Link
            href="/upload"
            className="min-h-[44px] px-4 inline-flex items-center bg-accent hover:bg-accent-hover text-white rounded-[2px] text-sm font-medium transition-colors"
          >
            Back to upload
          </Link>
        </div>
      </div>
    </div>
  );
}
