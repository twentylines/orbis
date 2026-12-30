import { useCallback, useLayoutEffect, useRef, useState, type HTMLAttributes } from 'react';
import { IconArrowsMaximize, IconArrowsMinimize, IconMinus, IconX } from '@tabler/icons-react';
import type { WindowLook } from '@runtipi/common/schemas/theme/manifest';
import type { WindowBar } from '@runtipi/common/schemas/theme/registry';
import type { PageWindow, PageWorkspace } from './page-workspace';

/** What a frame needs to know about its window. */
export type FrameProps = {
  item: PageWindow;
  workspace: PageWorkspace;
  /** The name of the window has to carry it. */
  titleId: string;
  active: boolean;
  small: boolean;
  /** One page at a time fills the screen, so there is nothing to minimise and Home cannot be closed. */
  fills?: boolean;
  maximised: boolean;
  /** What the theme says about windows such as this one. */
  look?: WindowLook | undefined;
  /** Makes an element move the window. */
  handle: HTMLAttributes<HTMLElement>;
  /** The page itself. It is drawn outside of the frame, so that no frame can take what somebody typed with it. */
  body: HTMLElement;
  /** Questions of this window stand here when the theme asks in a bar. */
  question: HTMLElement;
  bars: WindowBars;
  /** Its picture, when it is not the one of the page. */
  icon?: string;
  /** False where Cancel is the way out. */
  closes?: boolean;
};

/** The frame decides where a bar stands, also one that the page brings. */
export function useWindowBars() {
  const [places, setPlaces] = useState<Partial<Record<WindowBar, HTMLElement>>>({});
  const [brought, setBrought] = useState<readonly WindowBar[]>([]);
  const placeBar = useCallback((bar: WindowBar, place: HTMLElement) => {
    setPlaces((now) => ({ ...now, [bar]: place }));
    return () => setPlaces((now) => (now[bar] === place ? Object.fromEntries(Object.entries(now).filter(([name]) => name !== bar)) : now));
  }, []);
  const bringBar = useCallback((bar: WindowBar) => {
    setBrought((now) => [...now, bar]);
    return () => setBrought((now) => now.filter((_, at) => at !== now.indexOf(bar)));
  }, []);
  return { places, brought, placeBar, bringBar };
}
export type WindowBars = Pick<ReturnType<typeof useWindowBars>, 'brought' | 'placeBar'>;

export function BarPlace({ bar, bars: { placeBar } }: { bar: WindowBar; bars: WindowBars }) {
  const place = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => (place.current ? placeBar(bar, place.current) : undefined), [bar, placeBar]);
  return <div ref={place} className="page-window-place" />;
}

export function BodyPlace({ body }: { body: HTMLElement }) {
  const place = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    place.current?.append(body);
  }, [body]);
  return <div ref={place} className="page-window-place" />;
}

export const WindowName = ({ item, titleId, hidden }: Pick<FrameProps, 'item' | 'titleId'> & { hidden?: boolean }) => (
  <h2 id={titleId} className={hidden ? 'visually-hidden' : undefined}>
    {item.title}
    {item.unsaved ? (
      <>
        {' '}
        <span className="visually-hidden">(unsaved changes)</span>
      </>
    ) : null}
  </h2>
);

export function WindowButtons({
  item: { key: id, title, page },
  workspace,
  active,
  small,
  maximised,
  look,
  fills = false,
  closes = !fills || page !== 'home',
}: Omit<FrameProps, 'titleId' | 'handle' | 'body' | 'question' | 'bars'>) {
  return (
    <>
      {fills ? null : (
        <button
          type="button"
          part="window.button.minimise"
          data-active={active}
          aria-label={`Minimize ${title}`}
          onClick={() => workspace.minimise(id)}
        >
          <IconMinus size={16} aria-hidden="true" />
        </button>
      )}
      {small || look?.fixed ? null : (
        <button
          type="button"
          part="window.button.maximise"
          data-active={active}
          data-maximised={maximised || undefined}
          aria-label={maximised ? `Restore the size of ${title}` : `Maximize ${title}`}
          onClick={() => workspace.maximise(id, !maximised)}
        >
          {maximised ? <IconArrowsMinimize size={16} aria-hidden="true" /> : <IconArrowsMaximize size={16} aria-hidden="true" />}
        </button>
      )}
      {closes ? (
        <button type="button" part="window.button.close" data-active={active} aria-label={`Close ${title}`} onClick={() => void workspace.close(id)}>
          <IconX size={16} aria-hidden="true" />
        </button>
      ) : null}
    </>
  );
}
