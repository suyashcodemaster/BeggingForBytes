'use client';

import { Button } from '@/components/ui/button';
import { useState } from 'react';

export function Digest({ value }: { value: string }) {
  const [feedback, setFeedback] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback('Digest copied.');
    } catch {
      setFeedback('Select the digest to copy it manually.');
    }
  }
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="kicker">SHA-256</span>
        <Button onClick={copy} variant="ghost" className="px-0 underline underline-offset-4">
          Copy digest
        </Button>
      </div>
      <p className="font-mono text-xs break-all bg-canvas border border-border-muted p-3 select-all">
        {value}
      </p>
      {feedback && (
        <p role="status" className="text-sm mt-2">
          {feedback}
        </p>
      )}
    </div>
  );
}
