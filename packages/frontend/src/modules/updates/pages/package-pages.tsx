import { useReducedMotion } from '@/desktop/motion-preferences';
import { IconPackages } from '@tabler/icons-react';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';

function Page({ children }: { children: ReactNode }) {
  return <div inert={!useIsPresent()}>{children}</div>;
}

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
    target?.scrollIntoView?.({ block: 'nearest', behavior: reduced ? 'instant' : 'smooth' });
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
      <AnimatePresence initial={false} mode="popLayout">
        <motion.div
          key={showing ? 'packages' : 'overview'}
          initial={{ x: showing ? '100%' : '-28%', opacity: 0 }}
          animate={{ x: '0%', opacity: 1 }}
          exit={{ x: showing ? '100%' : '-28%', opacity: 0 }}
          transition={{ duration: reduced ? 0 : 0.38, ease: [0.22, 0.78, 0.22, 1] }}
        >
          <Page>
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
                    Package details
                  </button>
                ) : null,
              )
            )}
          </Page>
        </motion.div>
      </AnimatePresence>
    </fieldset>
  );
}
