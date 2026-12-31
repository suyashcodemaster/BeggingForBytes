import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getAuth } from '@/lib/auth';
import { TransferHistoryList } from '@/components/TransferHistoryList';

export const dynamic = 'force-dynamic';

export default async function DashboardPage() {
  const session = await getAuth().api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 sm:px-6 sm:py-10">
      <TransferHistoryList />
    </div>
  );
}
