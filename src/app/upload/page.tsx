import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getAuth } from '@/lib/auth';
import { UploadWorkspace } from '@/components/UploadWorkspace';

export const dynamic = 'force-dynamic';

export default async function UploadPage() {
  const session = await getAuth().api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  return (
    <div className="max-w-2xl mx-auto px-4 py-8 sm:px-6 sm:py-10">
      <UploadWorkspace />
    </div>
  );
}
