'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { readShareInput } from '@/lib/share-input';

export function HomeRetrieveForm() {
  const [code, setCode] = useState('');
  const router = useRouter();
  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const cleaned = readShareInput(code);
    if (cleaned) router.push('/s#' + encodeURIComponent(cleaned));
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-2">
      <label htmlFor="home-code-input" className="block text-sm text-ink-secondary">
        Paste a sharing link or enter the 10-character code.
      </label>
      <div className="flex flex-col sm:flex-row gap-2">
        <Input
          id="home-code-input"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="ABCDE-FGHJK"
          maxLength={2048}
          autoComplete="off"
          spellCheck={false}
          className="font-mono text-lg tracking-wider uppercase"
        />
        <Button variant="secondary" size="lg" className="shrink-0" disabled={!readShareInput(code)}>
          Continue
        </Button>
      </div>
      <p className="text-xs text-ink-secondary">No account needed to receive a file.</p>
    </form>
  );
}
