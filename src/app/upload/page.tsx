import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';
import { getAuth } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export default async function UploadPage() {
  const session = await getAuth().api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  return (
    <div className="max-w-2xl mx-auto px-4 py-8 sm:px-6 sm:py-12 space-y-6">
      <div className="bg-surface border border-border-muted rounded-[2px] p-6 space-y-3">
        <p className="font-mono text-xs uppercase tracking-[0.12em] text-ink-secondary">
          BFB // Upload Workspace
        </p>
        <h1 className="text-2xl font-semibold tracking-[-0.02em]">Signed in as {session.user.name}</h1>
        <p className="text-sm text-ink-secondary font-mono">{session.user.email}</p>
        <p className="text-sm text-ink-secondary">
          Session verified via Better Auth DB cookie. The multipart upload engine is next in Phase 2 (control plane) and
          Phase 3 (browser uploader).
        </p>
        <div className="pt-2">
          <Link
            href="/dashboard"
            className="min-h-[44px] px-4 inline-flex items-center border border-border-strong rounded-[2px] text-sm font-medium hover:bg-ink-primary hover:text-canvas transition-colors"
          >
            Go to transfer history
          </Link>
        </div>
      </div>
    </div>
  );
}
