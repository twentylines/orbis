import { Suspense, useEffect, useState } from 'react';
import { createLazy } from '@/lib/lazy-component';
import { assistantEvent, assistantQuestion } from './assistant-access';

const panel = createLazy(
  () => import('./assistant-panel'),
  (module) => module.AssistantPanel,
);

/** Loads and mounts nothing until somebody asks for it. */
export function Assistant() {
  const [request, setRequest] = useState<{ question: string }>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const requested = (event: Event) => {
      setRequest({ question: assistantQuestion(event) });
      setOpen(true);
    };
    window.addEventListener(assistantEvent, requested);
    return () => window.removeEventListener(assistantEvent, requested);
  }, []);
  if (!request) return null;
  const Panel = panel.Component;
  return (
    <Suspense fallback={null}>
      <Panel open={open} request={request} onClose={() => setOpen(false)} />
    </Suspense>
  );
}
