import { IconActivity, IconDownload, IconPalette, IconPencil, IconPlus, IconSearch, type Icon } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { Suspense, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import { isAppUpdateAvailable } from '@/modules/updates/pages/app-update-available';

const updateAll = createLazy(
  () => import('@/modules/app/components/update-all-button/update-all-button'),
  (module) => module.UpdateAllDialog,
);

type Action = { label: string; Icon: Icon } & ({ to: string } | { does: 'update' | 'search' });
const actions: Record<string, Action> = {
  '/dashboard': { label: 'Edit Home', Icon: IconPencil, to: '/dashboard?edit' },
  '/apps': { label: 'Add custom app', Icon: IconPlus, to: '/apps/create' },
  '/app-store': { label: 'Themes', Icon: IconPalette, to: '/app-store?view=themes' },
  '/monitor': { label: 'Usage', Icon: IconActivity, to: '/monitor?section=usage' },
  '/updates': { label: 'Update all', Icon: IconDownload, does: 'update' },
  '/settings': { label: 'Search settings', Icon: IconSearch, does: 'search' },
};
const forOperators = new Set(['/apps', '/updates']);

export const useAppUpdateCount = () =>
  useQuery({ ...getInstalledAppsOptions(), select: ({ installed }) => installed.filter(isAppUpdateAvailable).length }).data ?? 0;

/** The one thing somebody does most on the open page. */
export function useDockAction(pathname: string, operator: boolean, updates: number): Action | null {
  const action = actions[pathname];
  if (!action || (!operator && forOperators.has(pathname)) || (pathname === '/updates' && !updates)) return null;
  return action;
}

export function DockAction({ action }: { action: Action | null }) {
  const navigate = useNavigate();
  const [asks, setAsks] = useState(false);
  // One that leaves keeps its picture until it is gone.
  const [last, setLast] = useState(action);
  if (action && action !== last) setLast(action);
  const asked = useOpenedOnce(asks);
  const button = useRef<HTMLButtonElement>(null);
  const Dialog = updateAll.Component;
  return (
    <>
      <button
        ref={button}
        type="button"
        className="desktop-dock-action"
        aria-label={last?.label}
        aria-haspopup={last && 'does' in last && last.does === 'update' ? 'dialog' : undefined}
        onPointerEnter={() => action && 'does' in action && action.does === 'update' && updateAll.preload()}
        onClick={() => {
          if (!action) return;
          if ('to' in action) void navigate(action.to);
          else if (action.does === 'update') setAsks(true);
          else document.querySelector<HTMLInputElement>('.settings-search input')?.focus();
        }}
      >
        {last ? <last.Icon key={last.label} size={20} stroke={1.9} aria-hidden="true" /> : null}
      </button>
      {asked ? (
        <Suspense>
          <Dialog anchor={button} isOpen={asks} onClose={() => setAsks(false)} />
        </Suspense>
      ) : null}
    </>
  );
}
