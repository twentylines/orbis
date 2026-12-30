import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FramedLook, type Look } from './active-look';
import type { LoadedTheme } from './loader/load-theme';
import { loadTheme, themeStyleMark } from './loader/load-theme';
import { limitMark } from './loader/own-limits';
import type { LookAddress } from './theme-choice';
import './theme-frame.css';

const patience = 20_000;
const sheetsOf = (from: Document) =>
  [...from.querySelectorAll<HTMLElement>('link[rel="stylesheet"], style')].filter(
    (sheet) => !sheet.hasAttribute(themeStyleMark) && !sheet.hasAttribute(limitMark),
  );

/** The page's own styles again, without the theme that is on the screen. */
async function copyStyles(target: Document) {
  await Promise.all(
    sheetsOf(document).map((sheet) => {
      const copy = target.importNode(sheet, true);
      const arrived = new Promise<void>((resolve) => {
        if (copy.localName !== 'link') return resolve();
        copy.addEventListener('load', () => resolve(), { once: true });
        copy.addEventListener('error', () => resolve(), { once: true });
      });
      target.head.append(copy);
      return arrived;
    }),
  );
}

function copyRoot(target: Document) {
  for (const [from, to] of [
    [document.documentElement, target.documentElement],
    [document.body, target.body],
  ] as const)
    for (const { name, value } of from.attributes) if (name !== 'style' && !name.startsWith('data-has-')) to.setAttribute(name, value);
  const root = target.documentElement;
  root.dataset.orbisFrame = '';
  for (const name of ['orbisTheme', 'orbisBase', 'orbisPainted', 'orbisThemeHeading', 'themeScheme', 'themeFrames']) delete root.dataset[name];
  // How large somebody wants to read holds everywhere. Their own colours are part of the look of the page.
  const scale = document.documentElement.style.getPropertyValue('--orbis-text-scale');
  if (scale) root.style.setProperty('--orbis-text-scale', scale);
}

type Drawn = { host: HTMLElement; look: Look | null; wallpaper: string | null | undefined };
type Props = {
  name: string;
  /** Null is the look of Orbis. */
  look: LookAddress | null;
  children: ReactNode;
};

/** Draws its children in another theme. The frame keeps the styles of that theme away from the page, and the width of the page is what its rules ask for. */
export function ThemeFrame({ name, look, children }: Props) {
  const outside = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const [drawn, setDrawn] = useState<Drawn>();
  const [problem, setProblem] = useState<string>();
  const [height, setHeight] = useState<number>();
  const [near, setNear] = useState(false);
  const url = look?.url;
  // biome-ignore lint/correctness/useExhaustiveDependencies: The address of its files names everything about it.
  const address = useMemo(() => look, [url]);

  useEffect(() => {
    if (!outside.current) return;
    const watch = new IntersectionObserver(([entry]) => entry?.isIntersecting && setNear(true), { rootMargin: '300px' });
    watch.observe(outside.current);
    return () => watch.disconnect();
  }, []);

  useEffect(() => {
    const target = ready ? frame.current?.contentDocument : null;
    if (!target) return;
    const running = new AbortController();
    let loaded: LoadedTheme | undefined;
    let limited: ReturnType<LoadedTheme['limit']>;
    const draw = async () => {
      setProblem(undefined);
      target.head.replaceChildren();
      copyRoot(target);
      const styles = copyStyles(target);
      if (address)
        loaded = await loadTheme(
          { theme: address.id, mode: null, scheme: null, look: address },
          {
            signal: AbortSignal.any([running.signal, AbortSignal.timeout(patience)]),
            complete: false,
            onPageFailed: () => undefined,
            elsewhere: true,
          },
        );
      const atMost = (work: Promise<unknown>) => Promise.race([work, new Promise((resolve) => setTimeout(resolve, patience))]);
      await atMost(styles);
      if (running.signal.aborted) return loaded?.dispose();
      limited = loaded?.limit(target);
      await limited?.ready;
      if (running.signal.aborted) return loaded?.dispose();
      limited?.apply();
      loaded?.dress(target);
      // Orbis takes another font for good when its own is not there at the first drawing.
      await atMost(Promise.allSettled([...target.fonts].filter(({ display }) => display === 'optional').map((font) => font.load())));
      if (running.signal.aborted) return loaded?.dispose();
      loaded?.look.theme?.paint(target.documentElement);
      const host = target.createElement('div');
      target.body.replaceChildren(host);
      setDrawn({ host, look: loaded?.look ?? null, wallpaper: loaded?.look.theme?.wallpaper });
    };
    draw().catch((error: unknown) => {
      if (!running.signal.aborted) setProblem(error instanceof Error ? error.message : 'Its files could not be read.');
    });
    return () => {
      running.abort();
      limited?.stop();
      setDrawn(undefined);
      loaded?.dispose();
    };
  }, [address, ready]);

  useEffect(() => {
    if (!drawn || !outside.current) return;
    const measure = () => {
      if (outside.current) drawn.host.style.inlineSize = `${outside.current.clientWidth}px`;
      setHeight(Math.ceil(drawn.host.getBoundingClientRect().height));
    };
    const watch = new ResizeObserver(measure);
    watch.observe(outside.current);
    watch.observe(drawn.host);
    measure();
    return () => watch.disconnect();
  }, [drawn]);

  return (
    <div ref={outside} className="theme-frame" style={height ? { blockSize: height } : undefined} aria-busy={!drawn && !problem}>
      {near && !problem ? (
        <iframe
          ref={frame}
          title={name}
          tabIndex={-1}
          inert
          srcDoc="<!doctype html>"
          style={{ inlineSize: window.innerWidth, blockSize: height ?? 1, visibility: drawn ? 'visible' : 'hidden' }}
          onLoad={() => setReady(true)}
        />
      ) : null}
      {problem ? <p role="alert">{`${name} cannot be shown. ${problem}`}</p> : null}
      {drawn
        ? createPortal(
            <FramedLook value={drawn}>
              <div
                className="theme-frame-ground"
                style={
                  drawn.wallpaper
                    ? { backgroundImage: `url("${drawn.wallpaper}")` }
                    : drawn.wallpaper === null
                      ? { backgroundImage: 'none' }
                      : undefined
                }
              >
                {children}
              </div>
            </FramedLook>,
            drawn.host,
          )
        : null}
    </div>
  );
}
