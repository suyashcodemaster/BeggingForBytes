import { requirePageSession } from '@/lib/api-utils';
import { UploadWorkspace } from '@/components/UploadWorkspace';

export const dynamic = 'force-dynamic';

export default async function UploadPage() {
  await requirePageSession();

  return (
    <div className="max-w-2xl mx-auto px-4 py-8 sm:px-6 sm:py-10">
      <UploadWorkspace />
    </div>
  );
}
