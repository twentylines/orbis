import { IconSearch } from '@tabler/icons-react';
import { type CSSProperties, memo, type ReactNode, type Ref, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { Spring } from '@/desktop/spring';
import type { Frames } from './frames';
import type { HomeGestures, Offer } from './home-gestures';

export type Piece = Offer & { name: string; words: string; wide: boolean; card: string | undefined; body: ReactNode };
export type AppChoice = { urn: string; name: string; logoUrl?: string | undefined; server?: string | undefined };
export type DrawerPlace = { sheet: boolean; fit: number; unit: number; gap: number; pad: number; columns: number };
export type DrawerHandle = { element: HTMLElement | null; focus: () => void };
type Props = {
  ref: Ref<DrawerHandle>;
  frames: Frames;
  gestures: () => HomeGestures | undefined;
  open: boolean;
  locked: boolean;
  place: DrawerPlace;
  /** Puts the drawer where it belongs. `shut` runs from 0 when it is open to 1. */
  arrange: (element: HTMLElement, shut: number) => void;
  groups: { title: string; pieces: Piece[] }[];
  apps: AppChoice[];
  note: ReactNode;
  menu: ReactNode;
  onAdd: (offer: Offer, face: Element) => void;
  onAddApp: (urn: string) => void;
  onClose: () => void;
};

const sourceOf = (button: HTMLElement) => button.parentElement ?? button;

/** A tile as it will look on Home, only smaller. */
const Face = memo(function Face({ piece: { body, card, size, wide }, place: { fit, unit, gap } }: { piece: Piece; place: DrawerPlace }) {
  const inner = useRef<HTMLSpanElement>(null);
  const [height, setHeight] = useState(unit);
  useLayoutEffect(() => {
    const element = inner.current;
    if (!element) return;
    const measure = () => setHeight(Math.min(element.offsetHeight || unit, card ? 2 * unit + gap : Number.POSITIVE_INFINITY));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(measure);
    watch.observe(element);
    return () => watch.disconnect();
  }, [card, unit, gap]);
  return (
    <span className="home-face" style={{ height: height * fit, '--home-fit': fit } as CSSProperties}>
      <span
        ref={inner}
        inert
        className={`workspace-widget ${card ? `workspace-widget-${card}` : 'workspace-widget-placed'}`}
        data-home-size={size}
        data-widget-size={card ? undefined : size}
        style={{ width: (wide ? 2 : 1) * unit + (wide ? gap : 0), '--orbis-tile': `${unit}px`, '--tile-gap': `${gap}px` } as CSSProperties}
      >
        <span className="workspace-widget-content">{body}</span>
      </span>
    </span>
  );
});

/** Everything that can still be put on Home, as it will look there. */
export function HomeDrawer({ ref, frames, gestures, open, locked, place, arrange, groups, apps, note, menu, onAdd, onAddApp, onClose }: Props) {
  const drawer = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [slide] = useState(() => new Spring(100, 300, 30));
  const [shown, setShown] = useState(open);
  const [search, setSearch] = useState('');
  const [allApps, setAllApps] = useState(false);
  if (open && !shown) setShown(true);
  useImperativeHandle(ref, () => ({ element: drawer.current, focus: () => field.current?.focus({ preventScroll: true }) }));
  const latest = useRef({ open, arrange });
  latest.current = { open, arrange };
  useLayoutEffect(
    () =>
      frames.add({
        springs: () => [slide],
        draw: () => {
          const element = drawer.current;
          if (!element) return;
          const shut = !latest.current.open && slide.value > 99.9;
          element.toggleAttribute('data-on', !shut);
          if (!shut) latest.current.arrange(element, slide.value / 100);
        },
      }),
    [frames, slide],
  );
  useLayoutEffect(() => {
    slide.target = open ? 0 : 100;
    frames.wake();
    if (open) {
      setSearch('');
      setAllApps(false);
      if (list.current) list.current.scrollTop = 0;
      return;
    }
    return frames.rest(() => setShown(false));
  }, [frames, open, slide]);

  const query = search.trim().toLocaleLowerCase();
  const fits = (...words: (string | undefined)[]) => words.join(' ').toLocaleLowerCase().includes(query);
  const found = groups
    .map(({ title, pieces }) => ({ title, pieces: pieces.filter(({ name, words }) => fits(name, words)) }))
    .filter(({ pieces }) => pieces.length);
  const foundApps = apps.filter(({ name, server }) => fits(name, server, 'app'));
  const appColumns = Math.max(1, Math.floor((place.fit * (place.columns * (place.unit + place.gap) - place.gap) + 24) / 78));
  // The tiles below stay in sight.
  const appsFirst = appColumns * (appColumns > 3 ? 2 : 3);
  const shownApps = allApps || query ? foundApps : foundApps.slice(0, appsFirst);

  const pull = (event: React.PointerEvent<HTMLElement>) => {
    // A finger beside the field counts as one on it, so that only a mouse can be told apart.
    if (!place.sheet || event.button || (event.pointerType === 'mouse' && (event.target as Element).closest('.home-search'))) return;
    const from = event.clientY;
    const height = drawer.current?.offsetHeight || 1;
    const listen = new AbortController();
    const end = (last?: PointerEvent) => {
      listen.abort();
      if (last && last.clientY - from > 70) return onClose();
      slide.target = 0;
      frames.wake();
    };
    const { signal } = listen;
    window.addEventListener(
      'pointermove',
      ({ clientY }) => {
        slide.snap(Math.max(-2, (100 * (clientY - from)) / height));
        frames.wake();
      },
      { signal },
    );
    window.addEventListener('pointerup', end, { signal });
    window.addEventListener('pointercancel', () => end(), { signal });
  };

  return (
    <section
      ref={drawer}
      part="gallery"
      className="home-drawer"
      aria-label="Add to Home"
      id="home-drawer"
      data-sheet={place.sheet || undefined}
      inert={!open || locked}
      style={{ '--home-columns': place.columns, '--home-gap': `${place.gap * place.fit}px`, '--home-pad': `${place.pad}px` } as CSSProperties}
    >
      {shown ? (
        <>
          <header onPointerDown={pull}>
            <label className="home-search">
              <IconSearch size={20} aria-hidden="true" />
              <input
                ref={field}
                type="search"
                placeholder="Search"
                aria-label="Search tiles and apps"
                autoComplete="off"
                spellCheck={false}
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  if (list.current) list.current.scrollTop = 0;
                }}
              />
            </label>
            {menu}
          </header>
          <div className="home-drawer-list" ref={list}>
            {foundApps.length ? (
              <section className="home-group">
                <header>
                  <h3 part="gallery.title">Apps</h3>
                  {foundApps.length > shownApps.length ? (
                    <button type="button" className="home-show-all" onClick={() => setAllApps(true)}>
                      Show all
                    </button>
                  ) : null}
                </header>
                <div className="home-pieces" data-apps>
                  {shownApps.map(({ urn, name, logoUrl, server }) => (
                    <div key={urn} part="gallery.item" className="home-piece">
                      <AppLogo urn={urn} url={logoUrl} size={54} alt="" loading="lazy" startupOptional />
                      <span className="home-piece-name">{name}</span>
                      {server ? <small>{server}</small> : null}
                      <button
                        type="button"
                        aria-label={`Add ${server ? `${name} on ${server}` : name}`}
                        onPointerDown={({ nativeEvent, currentTarget }) =>
                          gestures()?.take(nativeEvent, { app: urn, source: sourceOf(currentTarget) })
                        }
                        onClick={() => !gestures()?.dragged && onAddApp(urn)}
                      />
                    </div>
                  ))}
                </div>
              </section>
            ) : null}
            {found.map(({ title, pieces }) => (
              <section key={title} className="home-group">
                <h3 part="gallery.title">{title}</h3>
                <div className="home-pieces">
                  {pieces.map((piece) => {
                    const offer = { widget: piece.widget, size: piece.size };
                    return (
                      <div key={piece.widget} part="gallery.item" className="home-piece" data-wide={piece.wide || undefined}>
                        <Face piece={piece} place={place} />
                        <span className="home-piece-name">{piece.name}</span>
                        <button
                          type="button"
                          aria-label={`Add ${piece.name}`}
                          onPointerDown={({ nativeEvent, currentTarget }) =>
                            gestures()?.take(nativeEvent, { offer, source: sourceOf(currentTarget) })
                          }
                          onClick={({ currentTarget }) =>
                            !gestures()?.dragged && onAdd(offer, sourceOf(currentTarget).querySelector('.home-face') ?? currentTarget)
                          }
                        />
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
            {note}
            {query && !found.length && !foundApps.length ? <p>Nothing found.</p> : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
