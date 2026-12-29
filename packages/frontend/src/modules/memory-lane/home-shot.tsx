import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { greetingForHour, homeDate } from '@/modules/dashboard/pages/home-greeting-time';
import { useDesktopDisplay } from '@/desktop/preferences';
import { liveDesktop, stripCopy, surroundLike } from './desktop-copy';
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

function setText(desktop: HTMLElement, selector: string, text: string) {
  const element = desktop.querySelector(selector);
  if (element && element.textContent !== text) element.textContent = text;
}

const changing = '.workspace-widget-placed, .workspace-operations';
/** Two Homes with the same layout differ only by what they showed at the time. */
function swapChanging(copy: HTMLElement, desktop: HTMLElement) {
  const next = desktop.querySelectorAll(changing);
  copy.querySelectorAll(changing).forEach((part, at) => {
    const other = next[at];
    if (other && !part.isEqualNode(other)) part.replaceWith(other.cloneNode(true));
  });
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
    const was = copied.current;
    let desktop = was?.desktop;
    if (was && desktop && was.home.layout === home.layout) {
      if (was.home !== home) swapChanging(desktop, home.desktop);
    } else {
      desktop = home.desktop.cloneNode(true) as HTMLElement;
      surroundLike(live, element, desktop.dataset.desktopMode);
      const before = element.lastElementChild;
      for (const old of [...element.children]) if (old !== before) old.remove();
      element.append(desktop);
      const fade = waited && before ? desktop.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' }) : undefined;
      const clear = () => before?.remove();
      if (fade) fade.finished.then(clear, clear);
      else clear();
    }
    copied.current = { home, desktop };
    const date = new Date(at);
    setText(desktop, '.workspace-greeting h1', greetingForHour(date.getHours()));
    setText(desktop, '.workspace-greeting time', homeDate(date));
    markApps(desktop, apps, scope);
  }, [home, id, at, apps, scope, resolvedMode]);
  return failed && !home ? <LaneShot {...shot} /> : <div className="ml-now-copy ml-past-copy" ref={host} inert />;
}
