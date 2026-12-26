import { useLayoutEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { usePageFrame } from '@/desktop/page-frame';

/** Takes the whole inside of the window, so that only the conversation scrolls. */
export function Whole({ children }: { children: ReactNode }) {
  const place = usePageFrame()?.place;
  useLayoutEffect(() => {
    if (!place) return;
    place.dataset.drawn = '';
    return () => {
      delete place.dataset.drawn;
    };
  }, [place]);
  const page = <div className="page-arrangement ask-page">{children}</div>;
  return place ? createPortal(page, place) : page;
}
