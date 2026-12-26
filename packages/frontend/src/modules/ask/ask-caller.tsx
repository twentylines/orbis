import { Suspense } from 'react';
import { createLazy } from '@/lib/lazy-component';
import { useLookedAt } from './ask-window';
import { useResumes } from './use-resumes';

const notice = createLazy(
  () => import('./ask-notice'),
  ({ AskNotice }) => AskNotice,
);

/** For themes with windows: watches the conversations nobody sees while the window of the assistant is closed, minimised or shows another one. */
export function AskCaller() {
  const { all, first, checked } = useResumes();
  const looked = useLookedAt();
  const ids = [...new Set(first ? [first, ...all] : all)].filter((id) => id !== looked);
  return ids.length ? (
    <Suspense fallback={null}>
      <notice.Component ids={ids} checked={checked} />
    </Suspense>
  ) : null;
}
