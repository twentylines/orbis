import { IconAlertTriangle, IconChevronDown } from '@tabler/icons-react';
import { Suspense, useCallback, useRef, useState } from 'react';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';
import { serverSelector, useClusterConnection, useServerLabel } from '../cluster';
import { preloadClusterViews } from '../cluster-view';

const menu = createLazy(
  () => import('./atlas-menu'),
  (module) => module.AtlasMenu,
);
const ServerSelector = serverSelector.Component;

/** The server, the page and whether it answers. The menu grows out of it. */
export function AtlasChip({ page, leaving, onLogout }: { page: string; leaving: boolean; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const [rack, setRack] = useState(false);
  const racked = useOpenedOnce(rack);
  const chip = useRef<HTMLButtonElement>(null);
  const name = useServerLabel();
  const connection = useClusterConnection();
  const trouble = connection.state === 'connected' ? undefined : connection.label;
  useIdlePreload(menu.preload);
  const close = useCallback(() => setOpen(false), []);
  const gone = useCallback(() => setDrawn(false), []);
  const Menu = menu.Component;
  return (
    <>
      <button
        ref={chip}
        type="button"
        className="bar-chip bar-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${name}, ${page}. ${connection.description}. Server menu`}
        data-trouble={trouble ? '' : undefined}
        onPointerEnter={menu.preload}
        onFocus={menu.preload}
        onClick={() => {
          setDrawn(true);
          setOpen(true);
        }}
      >
        <OrbisLogo size={24} />
        <b>{name}</b>
        <span className="bar-chip-page">{trouble ?? page}</span>
        {trouble ? <IconAlertTriangle className="bar-chip-trouble" size={18} aria-hidden="true" /> : null}
        <IconChevronDown className="bar-chip-more" size={14} aria-hidden="true" />
      </button>
      {drawn ? (
        <Suspense fallback={null}>
          <Menu
            chip={chip}
            open={open}
            leaving={leaving}
            onClose={close}
            onGone={gone}
            onLogout={onLogout}
            onRack={() => {
              void preloadClusterViews();
              close();
              setRack(true);
            }}
          />
        </Suspense>
      ) : null}
      {racked ? (
        <Suspense fallback={null}>
          <ServerSelector open={rack} onOpenChange={setRack} returnFocus={() => chip.current} />
        </Suspense>
      ) : null}
    </>
  );
}
