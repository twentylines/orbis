import clsx from 'clsx';
import { type ComponentProps, memo, Suspense, useEffect } from 'react';
import { createLazy } from '@/lib/lazy-component';

const markdown = createLazy(
  () => import('./markdown'),
  (module) => module.Markdown,
);
export const preloadMarkdown = markdown.preload;

/** For pages that show a text as soon as their data arrives. */
export const usePreloadedMarkdown = () => useEffect(() => void markdown.preload(), []);

/** Fetched beside the page that shows it, so that the rest of the page can be drawn before. A text that did not change is not read again. */
export const LateMarkdown = memo(function LateMarkdown({ waiting, ...props }: ComponentProps<typeof markdown.Component> & { waiting?: string }) {
  return (
    <Suspense fallback={<div className={clsx('markdown', props.className)}>{waiting}</div>}>
      <markdown.Component {...props} />
    </Suspense>
  );
});
