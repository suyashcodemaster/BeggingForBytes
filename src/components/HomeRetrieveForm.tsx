'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';

export function HomeRetrieveForm() {
  const [code, setCode] = useState('');
  const router = useRouter();

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const cleaned = code.trim().toUpperCase();
    if (!cleaned) return;
    router.push(`/s#${encodeURIComponent(cleaned)}`);
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <label htmlFor="home-code-input" className="block text-xs font-mono uppercase tracking-wider text-ink-secondary">
        10-character sharing code
      </label>
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          id="home-code-input"
          type="text"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="ABCDE-FGHJK"
          autoComplete="off"
          spellCheck={false}
          className="flex-1 min-h-[44px] px-3 bg-surface border border-border-strong rounded-[2px] font-mono text-base uppercase tracking-[0.08em] text-ink-primary placeholder:text-ink-secondary/50"
        />
        <button
          type="submit"
          className="min-h-[44px] px-5 bg-ink-primary text-canvas font-medium text-sm rounded-[2px] hover:bg-ink-primary/85 transition-colors cursor-pointer shrink-0"
        >
          Retrieve file
        </button>
      </div>
      <p className="text-xs text-ink-secondary">
        Share links place the code in the URL fragment (<code className="font-mono">#CODE</code>) so it is not sent in server request logs or referrers.{' '}
        <Link href="/s" className="underline hover:text-ink-primary">
          Open full retrieve page
        </Link>
      </p>
    </form>
  );
}
