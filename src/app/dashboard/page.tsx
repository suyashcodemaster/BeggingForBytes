import { requirePageSession } from '@/lib/api-utils';
import { TransferHistoryList } from '@/components/TransferHistoryList';

export const dynamic = 'force-dynamic';

export default async function DashboardPage() {
  await requirePageSession();

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 sm:px-6 sm:py-10">
      <TransferHistoryList />
    </div>
  );
}
