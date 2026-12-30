import './past-copy.css';
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useDesktopDisplay } from '@/desktop/preferences';
import { liveDesktop, stripCopy, surroundLike } from './desktop-copy';
import { goOnTo } from './go-on-to';
import { dressHome } from './home-dress';
import type { DrawnHome, HomeShots } from './home-shots';
import { LaneShot, type ShotApp, type ShotProps } from './lane-shot';

type Props = ShotProps & { shots: HomeShots };

/** Marks what the moment did not save completely, or the one app the lane is about. */
function markApps(desktop: HTMLElement, apps: readonly ShotApp[], scope: string | null) {
  const states = new Map(apps.map(({ urn, state }) => [urn, state]));
  const entries = [...desktop.querySelectorAll<HTMLElement>('.workspace-app-entry[data-app]')];
  const single = apps.some(({ state }) => state === 'saved');
  const lone = scope !== null && entries.some(({ dataset }) => dataset.app === scope);
  for (const entry of entries) {
    const urn = entry.dataset.app ?? '';
    const state = lone ? (urn === scope ? 'saved' : 'faded') : (states.get(urn) ?? (single && !states.has(urn) ? 'faded' : undefined));
    if (state === entry.dataset.mlState) continue;
    if (state) entry.dataset.mlState = state;
    else delete entry.dataset.mlState;
  }
}

type Copy = { home: DrawnHome; desktop: HTMLElement };

/**
 * One moment as the Home it was, with the arrangement, apps, wallpaper and colours of then. While the lane moves, the same card
 * goes on to show another moment, and only what differs between the two is changed.
 */
export function HomeShot({ shots, ...shot }: Props) {
  const { stop, apps, scope } = shot;
  const host = useRef<HTMLDivElement>(null);
  const copied = useRef<Copy | null>(null);
  const shown = useRef('');
  const { resolvedMode } = useDesktopDisplay();
  const id = stop.kind === 'moment' ? stop.moment.id : '';
  const at = stop.kind === 'moment' ? stop.moment.at : 0;
  const home = useSyncExternalStore(shots.subscribe, () => shots.find(id));
  const failed = useSyncExternalStore(shots.subscribe, () => shots.failed);
  useLayoutEffect(() => {
    const element = host.current;
    const live = liveDesktop();
    if (!element || !live) return;
    const waited = shown.current === id;
    shown.current = id;
    const was = copied.current;
    // While the lane moves, a card keeps the Home it showed before, with the time of its own moment.
    if (!home && was) return dressHome(was.desktop, at, was.home.clock);
    // Until it is drawn only the wallpaper is certain.
    element.toggleAttribute('data-waiting', !home);
    if (!home) {
      if (element.firstElementChild) return;
      const wall = live.cloneNode(false) as HTMLElement;
      const layer = live.querySelector('.desktop-wallpaper-layer');
      if (layer) wall.append(layer.cloneNode(true));
      stripCopy(wall);
      surroundLike(live, element, resolvedMode);
      element.append(wall);
      return;
    }
    let desktop = was?.desktop;
    const mode = home.desktop.dataset.desktopMode;
    if (was && desktop) {
      if (was.home.desktop.dataset.desktopMode !== mode) surroundLike(live, element, mode);
      goOnTo(desktop, was.home.desktop, home.desktop);
    } else {
      desktop = home.desktop.cloneNode(true) as HTMLElement;
      surroundLike(live, element, mode);
      const before = element.lastElementChild;
      element.append(desktop);
      const fade = waited && before ? desktop.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' }) : undefined;
      const clear = () => before?.remove();
      if (fade) fade.finished.then(clear, clear);
      else clear();
    }
    copied.current = { home, desktop };
    dressHome(desktop, at, home.clock);
    markApps(desktop, apps, scope);
  }, [home, id, at, apps, scope, resolvedMode]);
  return failed && !home ? <LaneShot {...shot} /> : <div className="ml-now-copy ml-past-copy" ref={host} inert />;
}
