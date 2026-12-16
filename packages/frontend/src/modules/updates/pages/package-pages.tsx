import { useReducedMotion } from '@/desktop/motion-preferences';
import { IconPackages } from '@tabler/icons-react';
import { SlidePages } from '@/components/ui/SlidePages';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';

export function PackagePages({
  renderOverview,
  available,
  fullUpgrade,
  renderPackages,
}: {
  renderOverview: (details: ReactNode) => ReactNode;
  available: boolean;
  fullUpgrade: boolean;
  renderPackages: () => ReactNode;
}) {
  const title = fullUpgrade ? 'Package details' : 'Package details and exclusions';
  const [open, setOpen] = useState(false);
  const showing = open && available;
  const reduced = useReducedMotion();
  const card = useRef<HTMLFieldSetElement>(null);
  const link = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const last = useRef(showing);
  useLayoutEffect(() => {
    if (!available) setOpen(false);
    if (last.current === showing) return;
    last.current = showing;
    const target = showing ? back.current : link.current;
    (target ?? card.current)?.focus({ preventScroll: true });
    card.current?.scrollIntoView?.({ block: 'nearest', behavior: reduced ? 'instant' : 'smooth' });
  }, [available, showing, reduced]);

  return (
    <fieldset
      ref={card}
      className="package-pages"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (showing && event.key === 'Escape' && !event.defaultPrevented) {
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <SlidePages step={showing ? 1 : 0} forward={showing}>
        {showing ? (
          <>
            <header className="package-page-title">
              <button type="button" className="desktop-update-action secondary" ref={back} onClick={() => setOpen(false)}>
                Back
              </button>
              <h2>{title}</h2>
            </header>
            {renderPackages()}
          </>
        ) : (
          renderOverview(
            available ? (
              <button
                type="button"
                ref={link}
                className="desktop-update-action secondary package-open"
                aria-label={title}
                onClick={() => setOpen(true)}
              >
                <IconPackages size={18} aria-hidden="true" />
                <span className="orbis-control-label">Package details</span>
              </button>
            ) : null,
          )
        )}
      </SlidePages>
    </fieldset>
  );
}
