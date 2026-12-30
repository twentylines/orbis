import { IconActivity, IconDownload, IconPalette, IconPencil, IconPlus, IconSearch, type Icon } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import { isAppUpdateAvailable } from '@/modules/updates/pages/app-update-available';

const question = createLazy(
  () => import('./dock-update-all'),
  (module) => module.DockUpdateAll,
);

type Action = { label: string; Icon: Icon } & ({ to: string } | { does: 'ask' | 'search' });
const actions: Record<string, Action> = {
  '/dashboard': { label: 'Edit Home', Icon: IconPencil, to: '/dashboard?edit' },
  '/apps': { label: 'Add custom app', Icon: IconPlus, to: '/apps/create' },
  '/app-store': { label: 'Themes', Icon: IconPalette, to: '/app-store?view=themes' },
  '/monitor': { label: 'Usage', Icon: IconActivity, to: '/monitor?section=usage' },
  '/updates': { label: 'Update all', Icon: IconDownload, does: 'ask' },
  '/settings': { label: 'Search settings', Icon: IconSearch, does: 'search' },
};
const forOperators = new Set(['/apps', '/updates']);

/** The one thing somebody does most on the open page. What needs a yes asks for it on the tile itself. */
export function useDockAction(pathname: string, operator: boolean) {
  const count = useQuery({ ...getInstalledAppsOptions(), select: ({ installed }) => installed.filter(isAppUpdateAvailable).length }).data ?? 0;
  const [asked, setAsked] = useState<string>();
  const found = actions[pathname];
  const action = !found || (!operator && forOperators.has(pathname)) || (pathname === '/updates' && !count) ? null : found;
  const asks = action !== null && asked === pathname;
  const ask = useCallback((next: boolean) => setAsked(next ? pathname : undefined), [pathname]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Another page takes the question back.
  useEffect(() => setAsked(undefined), [pathname]);
  return { action, count, asks, ask };
}

/** What is only just coming up cannot be focused in the same frame. */
function focusSoon(find: () => HTMLElement | null | undefined) {
  let left = 30;
  let frame = 0;
  const again = () => {
    const node = find();
    node?.focus({ preventScroll: true });
    if ((!node || document.activeElement !== node) && left-- > 0) frame = requestAnimationFrame(again);
  };
  again();
  return () => cancelAnimationFrame(frame);
}

export function DockAction({ action, count, asks, ask }: ReturnType<typeof useDockAction>) {
  const navigate = useNavigate();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLFieldSetElement>(null);
  // One that leaves keeps its picture until it is gone.
  const [last, setLast] = useState(action);
  if (action && action !== last) setLast(action);
  const asked = useOpenedOnce(asks);
  const Question = question.Component;
  const byKeyboard = useRef(false);
  useEffect(() => {
    if (!asks) {
      if (!byKeyboard.current) return;
      byKeyboard.current = false;
      return focusSoon(() => button.current);
    }
    const stop = byKeyboard.current ? focusSoon(() => panel.current?.querySelector('button')) : undefined;
    const outside = ({ target }: PointerEvent) => {
      if (!(target instanceof Node) || panel.current?.contains(target)) return;
      byKeyboard.current = false;
      ask(false);
    };
    const leave = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      ask(false);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', leave);
    return () => {
      stop?.();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', leave);
    };
  }, [asks, ask]);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="desktop-dock-action"
        aria-label={last?.label}
        aria-expanded={last && 'does' in last && last.does === 'ask' ? asks : undefined}
        inert={asks || undefined}
        onPointerEnter={() => action && 'does' in action && action.does === 'ask' && void question.preload()}
        onClick={(event) => {
          if (!action) return;
          if ('to' in action) void navigate(action.to);
          else if (action.does === 'search') document.querySelector<HTMLInputElement>('.settings-search input')?.focus();
          else {
            byKeyboard.current = event.detail === 0;
            void question.preload().then(() => ask(true));
          }
        }}
      >
        {last ? <last.Icon key={last.label} size={20} stroke={1.9} aria-hidden="true" /> : null}
      </button>
      <fieldset ref={panel} className="desktop-dock-ask" aria-label={last?.label} inert={!asks || undefined}>
        {asked ? (
          <Suspense>
            <Question asks={asks} count={count} close={() => ask(false)} />
          </Suspense>
        ) : null}
      </fieldset>
    </>
  );
}
