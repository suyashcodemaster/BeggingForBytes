'use client';

import { Button } from '@/components/ui/button';
import { useLayoutEffect, useId, useRef, type ReactNode } from 'react';

export function Dialog({
  title,
  children,
  onClose,
  closeLabel = 'Close dialog',
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  closeLabel?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const trigger = document.activeElement;
    const el = dialog.current!;
    el.showModal();
    return () => {
      el.close();
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      role="dialog"
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialog.current) onClose();
      }}
      className="w-[min(30rem,calc(100%-2rem))] border border-border-strong bg-surface rounded-[2px]"
    >
      <div className="px-4 pb-5 sm:px-6 space-y-4">
        <div className="flex items-center justify-between gap-2 border-b border-border-muted pt-2 pb-1.5">
          <h2 id={id} className="font-semibold text-lg">
            {title}
          </h2>
          <Button variant="ghost" size="icon" aria-label={closeLabel} onClick={onClose}>
            ✕
          </Button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
