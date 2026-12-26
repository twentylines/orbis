import type { ReactNode } from 'react';
import { Button } from '@/components/ui/Button';

export function DelayedRouteLoading({ label = 'Loading page…' }: { label?: string }) {
  return (
    <output part="loading" className="desktop-route-loading" data-section-loading>
      <span part="loading.drawing" className="desktop-route-loading-lines" aria-hidden="true">
        <span className="orbis-skeleton" />
        <span className="orbis-skeleton" />
        <span className="orbis-skeleton" />
      </span>
      <span part="loading.text" className="visually-hidden">
        {label}
      </span>
    </output>
  );
}

/** Stands in place of a page or section that broke or could not be loaded. */
export function SectionUnavailable({
  children = 'This section could not be loaded.',
  retry,
  offer,
}: {
  children?: string;
  retry: () => void;
  offer?: ReactNode;
}) {
  return (
    <output part="notice" data-level="error" className="desktop-section-unavailable">
      <span part="notice.text">{children}</span>
      <Button onClick={retry}>Retry</Button>
      {offer}
    </output>
  );
}
