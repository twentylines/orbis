import { prefersReducedMotion } from './motion-setting';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import type { DesktopAppearance } from '@runtipi/common/schemas/desktop-appearance';
import {
  resolveWallpaperKey,
  presetWallpaperSources,
  presetWallpaperPreviews,
  themePresets,
  presetWidth,
  taggedWallpaperColours,
  wallpaperSources,
  type WallpaperChoice,
  type WallpaperPresentationColours,
} from './wallpaper-presets';
import { readWallpaperImage, rememberBrowserWallpaper, wallpaperCacheEvent } from './wallpaper-cache';
import './wallpaper.css';
import { WallpaperTransition } from './wallpaper-transition';
import { selectWallpaperColours } from '@runtipi/common/schemas/wallpaper-palette';

function presetPreview(source: string) {
  const preset = themePresets.find((key) => presetWallpaperSources[key] === source);
  return preset ? presetWallpaperPreviews[preset] : undefined;
}

const presets = new Set<string>(Object.values(presetWallpaperSources));
export const smaller = (source: string) => (import.meta.env.PROD && presets.has(source) ? source.replace('.webp', '-1920.webp') : source);

export function imagePixels(image: HTMLImageElement) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 96;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context || !image.naturalWidth || !image.naturalHeight) throw new Error('Wallpaper pixels are unavailable.');
  context.drawImage(image, 0, 0, 96, 96);
  return context.getImageData(0, 0, 96, 96).data;
}

const subscribeMotion = (changed: () => void) => {
  try {
    const query = matchMedia('(prefers-reduced-motion: reduce)');
    query.addEventListener('change', changed);
    return () => query.removeEventListener('change', changed);
  } catch {
    return () => undefined;
  }
};
const fullMotion = () => false;

function WallpaperImages({
  source,
  imageStyle,
  reduced,
  onError,
  prepare,
  onReveal,
}: {
  source: string;
  imageStyle: CSSProperties;
  reduced: boolean;
  onError?: () => void;
  prepare: (image: HTMLImageElement) => boolean;
  onReveal: (image: HTMLImageElement) => void;
}) {
  const callbacks = useRef({ onError, prepare, onReveal });
  callbacks.current = { onError, prepare, onReveal };
  const render = useRef<(frames: ReturnType<WallpaperTransition['snapshot']>) => void>(() => undefined);
  const transition = useRef<WallpaperTransition | null>(null);
  if (!transition.current)
    transition.current = new WallpaperTransition(
      source,
      imageStyle,
      (frames) => render.current(frames),
      () => callbacks.current.onError?.(),
      undefined,
      (image) => callbacks.current.onReveal(image),
    );
  const model = transition.current;
  const [frames, setFrames] = useState(() => model.snapshot());
  render.current = setFrames;
  const decoding = useRef(new WeakSet<HTMLImageElement>());
  const loaded = (id: number, image: HTMLImageElement) => {
    if (!model.needsDecode(id) || decoding.current.has(image)) return;
    decoding.current.add(image);
    const ready = () => {
      if (!model.needsDecode(id)) return;
      if (image.complete && image.naturalWidth > 0 && callbacks.current.prepare(image)) model.loaded(id);
      else model.error(id);
    };
    if (typeof image.decode === 'function') {
      void image.decode().then(ready, () => {
        if (image.crossOrigin === 'anonymous') model.error(id);
        else ready();
      });
    } else ready();
  };
  useLayoutEffect(() => {
    model.activate();
    return () => model.deactivate();
  }, [model]);
  useLayoutEffect(() => model.request(source, imageStyle, reduced, presetPreview(source)), [model, source, imageStyle, reduced]);
  return frames.map((frame) => (
    <img
      key={frame.id}
      ref={(image) => {
        model.attach(frame.id, image);
        if (image?.complete && image.naturalWidth > 0) queueMicrotask(() => loaded(frame.id, image));
      }}
      srcSet={smaller(frame.source) === frame.source ? undefined : `${smaller(frame.source)} 1920w, ${frame.source} ${presetWidth(frame.source)}w`}
      sizes="max(100vw, calc(1600vh / 9))"
      src={frame.source}
      alt=""
      decoding="async"
      fetchPriority="high"
      data-wallpaper-displayed={frame.displayed || undefined}
      style={{ ...frame.style, opacity: frame.opacity }}
      onLoad={(event) => loaded(frame.id, event.currentTarget)}
      onError={() => model.error(frame.id)}
    />
  ));
}

export function useWallpaperImage(hash: string | null, authenticated: boolean, revision: number, onUnavailable?: () => void) {
  const [custom, setCustom] = useState<{ hash: string; source: string } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!hash) return;
    let disposed = false;
    let generation = 0;
    const objectUrls: string[] = [];
    const controller = new AbortController();
    const load = async () => {
      const current = ++generation;
      setFailed(false);
      try {
        const image = await readWallpaperImage(hash, authenticated, revision, AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]));
        if (disposed || generation !== current) return;
        if (!image) return setFailed(true);
        const source = URL.createObjectURL(image.blob);
        objectUrls.push(source);
        setCustom({ hash, source });
        if (!image.cached) void rememberBrowserWallpaper(hash, image.blob);
      } catch {
        if (disposed || generation !== current) return;
        setFailed(true);
        onUnavailable?.();
      }
    };
    const changed = () => void load();
    if (!authenticated) window.addEventListener(wallpaperCacheEvent, changed);
    void load();
    return () => {
      disposed = true;
      controller.abort();
      window.removeEventListener(wallpaperCacheEvent, changed);
      for (const source of objectUrls) URL.revokeObjectURL(source);
    };
  }, [hash, authenticated, revision, onUnavailable]);
  return {
    source: custom?.hash === hash ? custom.source : null,
    failed,
    unavailable: () => {
      setCustom(null);
      setFailed(true);
      onUnavailable?.();
    },
  };
}

export function WallpaperLayer({
  choice,
  authenticated = false,
  revision = 0,
  onUnavailable,
  automaticColours = false,
  onReveal,
}: {
  choice: WallpaperChoice & { appearance?: Partial<DesktopAppearance> };
  authenticated?: boolean;
  revision?: number;
  onUnavailable?: () => void;
  automaticColours?: boolean;
  onReveal?: (colours: WallpaperPresentationColours | null) => void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const [revealed, setRevealed] = useState<{ source: string; image: string; glass: string } | null>(null);
  const preparedColours = useRef(new WeakMap<HTMLImageElement, WallpaperPresentationColours>());
  const systemReducedMotion = useSyncExternalStore(subscribeMotion, prefersReducedMotion, fullMotion);
  const value = {
    wallpaperImage: null,
    wallpaperFit: 'cover' as const,
    wallpaperX: 50,
    wallpaperY: 0,
    wallpaperDim: 0,
    wallpaperBlur: 0,
    motion: 'system' as const,
    lowEffects: false,
    ...choice.appearance,
  };
  const hash = choice.wallpaperMode === 'custom' ? value.wallpaperImage : null;
  const custom = useWallpaperImage(hash, authenticated, revision, onUnavailable);
  const protectedText = Boolean(
    hash || value.wallpaperFit !== 'cover' || value.wallpaperX !== 50 || value.wallpaperY !== 0 || value.wallpaperDim || value.wallpaperBlur,
  );
  const fallback = wallpaperSources[resolveWallpaperKey(choice)];
  const source = hash ? (custom.source ?? revealed?.image ?? null) : fallback;
  const waiting = custom.failed ? fallback : smaller(fallback);
  const surfaceSource = revealed?.glass ?? null;
  const wallpaperFilter = value.lowEffects || !value.wallpaperBlur ? '' : `blur(${value.wallpaperBlur}px)`;
  const wallpaperScale = wallpaperFilter ? 'scale(1.08)' : '';
  const prepare = useCallback(
    (image: HTMLImageElement) => {
      const current = image.getAttribute('src');
      if (!current) return false;
      if (!automaticColours || preparedColours.current.has(image)) return true;
      try {
        const colours =
          taggedWallpaperColours(source && current === presetPreview(source) ? source : current) ?? selectWallpaperColours(imagePixels(image));
        preparedColours.current.set(image, colours);
        return true;
      } catch {
        return false;
      }
    },
    [automaticColours, source],
  );
  const reveal = useCallback(
    (image: HTMLImageElement) => {
      const current = image.getAttribute('src');
      if (!current || !source || (current !== source && current !== presetPreview(source))) return;
      // Keep the first decoded image for the blurred material. Replacing it
      // again as the full wallpaper arrives can expose the flat base colour.
      const decoded = image.currentSrc || current;
      setRevealed((previous) => {
        if (previous?.source === source && previous.image === decoded) return previous;
        const glass = previous?.source === source ? previous.glass : decoded;
        return { source, image: decoded, glass };
      });
      onReveal?.(automaticColours && prepare(image) ? (preparedColours.current.get(image) ?? null) : null);
    },
    [automaticColours, onReveal, prepare, source],
  );
  useEffect(() => {
    for (const image of layer.current?.querySelectorAll<HTMLImageElement>('img[data-wallpaper-displayed="true"]') ?? [])
      if (image.complete && image.naturalWidth > 0 && prepare(image)) reveal(image);
  }, [prepare, reveal]);
  useLayoutEffect(() => {
    const surface = layer.current?.parentElement;
    if (!surface) return;
    // Safari’s toolbar extension follows the unfiltered, full-resolution wallpaper.
    let current = true;
    // The browser chooses the size of the picture right after this. Glass that waits for it must not fetch another size.
    if (!surfaceSource)
      queueMicrotask(() => {
        const chosen = layer.current?.querySelector('img')?.currentSrc || waiting;
        if (current) surface.style.setProperty('--orbis-wallpaper-image', `url(${JSON.stringify(chosen)})`);
      });
    const properties = {
      '--orbis-wallpaper-image': surfaceSource ? `url(${JSON.stringify(surfaceSource)})` : 'none',
      '--orbis-wallpaper-full': revealed?.image ? `url(${JSON.stringify(revealed.image)})` : 'var(--orbis-wallpaper-image)',
      '--orbis-wallpaper-fit': value.wallpaperFit,
      '--orbis-wallpaper-filter': wallpaperFilter,
      '--orbis-wallpaper-scale': wallpaperScale,
      '--orbis-wallpaper-position': `${value.wallpaperX}% ${value.wallpaperY}%`,
      '--orbis-wallpaper-dim': String(value.wallpaperDim / 100),
    };
    const previous = Object.keys(properties).map((property) => [property, surface.style.getPropertyValue(property)] as const);
    for (const [property, next] of Object.entries(properties)) surface.style.setProperty(property, next);
    return () => {
      current = false;
      for (const [property, before] of previous) {
        if (before) surface.style.setProperty(property, before);
        else surface.style.removeProperty(property);
      }
    };
  }, [
    surfaceSource,
    waiting,
    revealed?.image,
    value.wallpaperFit,
    value.wallpaperX,
    value.wallpaperY,
    value.wallpaperDim,
    wallpaperFilter,
    wallpaperScale,
  ]);
  return (
    <div
      ref={layer}
      part="wallpaper"
      className="desktop-wallpaper-layer"
      data-wallpaper-managed="true"
      aria-hidden="true"
      data-custom={Boolean(hash)}
      data-protect={protectedText}
      data-wallpaper-reduced={Boolean(systemReducedMotion) || value.motion === 'reduced' || value.lowEffects || undefined}
      data-wallpaper-state={hash ? (source ? 'ready' : custom.failed ? 'unavailable' : 'loading') : 'ready'}
      style={{ '--wallpaper-dim': value.wallpaperDim / 100 } as CSSProperties}
    >
      {source ? (
        <WallpaperImages
          source={source}
          reduced={Boolean(systemReducedMotion) || value.motion === 'reduced' || value.lowEffects}
          imageStyle={{
            objectFit: value.wallpaperFit,
            objectPosition: `${value.wallpaperX}% ${value.wallpaperY}%`,
            filter: wallpaperFilter || undefined,
            transform: wallpaperScale || undefined,
          }}
          onError={hash ? custom.unavailable : undefined}
          prepare={prepare}
          onReveal={reveal}
        />
      ) : null}
      <div className="desktop-wallpaper-hue" />
      <div className="desktop-wallpaper-shade" />
      <div className="desktop-wallpaper-dim" />
    </div>
  );
}
