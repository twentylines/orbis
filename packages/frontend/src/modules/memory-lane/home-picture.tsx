import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { ServerMark } from '@/components/server-mark/server-mark';
import { useDesktopPreferences } from '@/desktop/preferences';
import { Spring } from '@/desktop/spring';
import { showKeptPictures } from '@/lib/private-files';
import type { HistoryMoment } from '../history/history-api';
import { liveDesktop, pictured, surroundLike } from './desktop-copy';
import { dressClock, dressHome } from './home-dress';
import { HomeShots } from './home-shots';
import { shapeOf, type Stop } from './lane-model';
import type { LaneSource } from './lane-source';

const HomeStage = lazy(() => import('./home-stage').then((module) => ({ default: module.HomeStage })));

const still = new Spring(0, 1, 1);
/** Drawn Homes stay for the next visit, as long as Orbis looks the same around them. */
const kept = new Map<string, { look: string; shots: HomeShots }>();
const shotsFor = (server: string, look: string) => {
  const before = kept.get(server);
  if (before?.look === look) return before.shots;
  const shots = new HomeShots();
  kept.set(server, { look, shots });
  return shots;
};

const loaded = (element: HTMLLinkElement) =>
  new Promise<void>((resolve) => {
    element.addEventListener('load', () => resolve(), { once: true });
    element.addEventListener('error', () => resolve(), { once: true });
  });

/** Puts a copy of a desktop into an empty page as large as the window. There it meets neither the styles nor the parts of Orbis. */
async function fill(page: Document, desktop: HTMLElement) {
  const { documentElement: root, body } = document;
  for (const { name, value } of root.attributes) page.documentElement.setAttribute(name, value);
  for (const { name, value } of body.attributes) page.body.setAttribute(name, value);
  page.body.style.cssText += ';margin:0;overflow:hidden;background:none';
  const sheets = [...document.querySelectorAll<HTMLElement>('link[rel="stylesheet"], style')].map((sheet) => page.importNode(sheet, true));
  const waiting = sheets.filter((sheet): sheet is HTMLLinkElement => sheet.localName === 'link').map(loaded);
  const wrapper = page.createElement('div');
  wrapper.className = 'ml-now-copy ml-past-copy';
  const live = liveDesktop();
  if (live) surroundLike(live, wrapper, desktop.dataset.desktopMode);
  wrapper.append(page.importNode(desktop, true));
  page.head.append(...sheets);
  page.body.replaceChildren(wrapper);
  showKeptPictures(wrapper);
  const pictures = [...wrapper.querySelectorAll('img')].map((image) => image.decode().catch(() => undefined));
  await Promise.race([Promise.all([...waiting, ...pictures, page.fonts?.ready]), new Promise((resolve) => setTimeout(resolve, 4000))]);
}

type View = { width: number; height: number };
/** The size of the window, which is the shape of the picture. */
export function useView() {
  const [view, setView] = useState<View>(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    let timer = 0;
    const resize = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setView({ width: window.innerWidth, height: window.innerHeight }), 300);
    };
    window.addEventListener('resize', resize);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('resize', resize);
    };
  }, []);
  return view;
}

type Props = { source: LaneSource; moment: HistoryMoment | undefined; view: View; active: boolean };
/** The Home of the last moment, as small as a photograph. */
export function HomePicture({ source, moment, view, active }: Props) {
  const { preferences, resolvedMode } = useDesktopPreferences();
  const box = useRef<HTMLDivElement>(null);
  const [quiet, setQuiet] = useState(false);
  const { preset, colours, wallpaper, wallpaperMode, wallpaperPreset, appearance } = preferences;
  const look = JSON.stringify([resolvedMode, preset, colours, wallpaper, wallpaperMode, wallpaperPreset, appearance, view]);
  const shots = shotsFor(source.server?.id ?? '', look);
  const id = moment?.id ?? '';
  const at = moment?.at ?? 0;
  const home = useSyncExternalStore(shots.subscribe, () => shots.exact(id));
  const failed = useSyncExternalStore(shots.subscribe, () => shots.failed);
  const moments = source.history?.moments;
  const stops = useMemo<Stop[]>(() => (moment ? [{ kind: 'moment', moment, shape: shapeOf(moment, moments ?? []) }] : []), [moment, moments]);

  useEffect(() => {
    // The page itself comes first.
    const wait = window.setTimeout(() => setQuiet(true), 500);
    return () => window.clearTimeout(wait);
  }, []);

  useEffect(() => {
    const element = box.current;
    if (!element || !home) return;
    const desktop = home.desktop.cloneNode(true) as HTMLElement;
    dressHome(desktop, at);
    const frame = document.createElement('iframe');
    frame.tabIndex = -1;
    frame.title = '';
    frame.dataset.homePicture = '';
    frame.style.cssText = `width:${view.width}px;height:${view.height}px;transform:scale(var(--picture-scale))`;
    const before = [...element.querySelectorAll('iframe')];
    element.append(frame);
    let current = true;
    const page = frame.contentDocument;
    if (!page) return frame.remove();
    pictured.set(frame, desktop);
    void fill(page, desktop).then(() => {
      if (!current) return;
      const drawn = dressClock(page, at);
      const kept = desktop.querySelector<HTMLElement>('.bar-dots');
      // A canvas loses its picture when it is copied, a background does not.
      if (drawn?.width && kept) kept.style.background = `url(${drawn.toDataURL()}) 0 0 / 100% 100%`;
      frame.dataset.ready = '';
      const fade = frame.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 320, easing: 'ease-out' });
      const clear = () => {
        for (const old of before) old.remove();
      };
      if (fade) fade.finished.then(clear, clear);
      else clear();
    });
    return () => {
      current = false;
      if (frame.dataset.ready === undefined) frame.remove();
    };
  }, [home, at, view]);

  return (
    <>
      <div className="mlc-home" ref={box} inert />
      {failed && !home && source.server ? <ServerMark id={source.server.id} /> : null}
      {quiet && active && moment && !home && !failed ? (
        <ErrorBoundary fallback={null} onError={() => shots.fail()}>
          <Suspense>
            <HomeStage source={source} stops={stops} index={0} shots={shots} travel={still} />
          </Suspense>
        </ErrorBoundary>
      ) : null}
    </>
  );
}
