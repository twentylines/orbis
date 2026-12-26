import { Suspense, useState } from 'react';
import { createLazy } from '@/lib/lazy-component';
import { useLookedAt } from './ask-window';
import { useResumes } from './use-resumes';

const notice = createLazy(
  () => import('./ask-notice'),
  ({ AskNotice }) => AskNotice,
);

/** For themes with windows: watches the conversation while the window of the assistant is closed or minimised. */
export function AskCaller() {
  const resumes = useResumes();
  const looked = useLookedAt();
  const [id, setId] = useState<string>();
  if (resumes && resumes !== id) setId(resumes);
  return id && id !== looked ? (
    <Suspense fallback={null}>
      <notice.Component key={id} id={id} />
    </Suspense>
  ) : null;
}
