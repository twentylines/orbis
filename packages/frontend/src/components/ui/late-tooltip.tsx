import { useEffect } from 'react';
import { createLazy } from '@/lib/lazy-component';
import { Suspense, type ComponentProps } from 'react';

const tooltip = createLazy(
  () => import('react-tooltip'),
  ({ Tooltip }) => Tooltip,
);

/** A tooltip that a page does not wait for. It is fetched once the page is drawn, before anybody can point at anything. */
export function LateTooltip(props: ComponentProps<typeof tooltip.Component>) {
  useEffect(() => void tooltip.preload(), []);
  return (
    <Suspense fallback={null}>
      <tooltip.Component {...props} />
    </Suspense>
  );
}
