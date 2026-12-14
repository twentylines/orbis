import type { ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import type { FrameworkSettingValues } from '@runtipi/common/schemas/theme-framework-preferences';
import { frameworkActionIds, type FrameworkMode } from '@runtipi/common/schemas/theme-framework-registry';
import {
  resolveThemeFrameworkIcon,
  resolveThemeFrameworkLayout,
  resolveThemeFrameworkTokens,
  type FrameworkProjection,
  type FrameworkProjectionHost,
} from '@runtipi/common/schemas/theme-framework-resolution';
import { useContext, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FrameworkAssetSession, fetchFrameworkAsset } from './framework-assets';
import { createFrameworkMeter, frameworkFontFamily } from './framework-layout-measure';
import { FrameworkLayoutView, prepareFrameworkImage, type FrameworkLayoutBindings } from './framework-layout-view';
import { applyFrameworkOverlayRegions, frameworkOverlayRegions } from './framework-overlay-placement';
import { frameworkVariantTokens, type FrameworkShellPalette } from './framework-shell-palette';

type Props = {
  document: ThemeFrameworkDocument;
  values: FrameworkSettingValues;
  mode: FrameworkMode;
  textScale: number;
  reducedMotion: boolean;
  measureCore: FrameworkProjectionHost['measureCore'];
  bindings: Omit<FrameworkLayoutBindings, 'icons' | 'onAssetError'>;
  fallback: ReactNode;
  pending?: ReactNode;
  className?: string;
  requiredCore?: readonly string[];
  onReady?: () => void;
  deferImages?: boolean;
  onPresentation?: (palette: FrameworkShellPalette | null) => void;
};

function luminance(hex: string) {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function visibleColour(colour: string, surface: string, minimum: number) {
  const foreground = luminance(colour);
  const background = luminance(surface);
  const ratio = (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
  return ratio >= minimum ? colour : background > 0.179 ? '#000000' : '#ffffff';
}

function renderTokens(tokens: ThemeFrameworkDocument['tokens']) {
  const { surface, ink, focus } = tokens.colours;
  return {
    ...tokens,
    backgroundInk: visibleColour(ink, tokens.colours.background, 4.5),
    colours: {
      ...tokens.colours,
      ink: visibleColour(ink, surface, 4.5),
      focus: visibleColour(focus, surface, 3),
    },
  };
}

function isVisibleImage(image: HTMLImageElement, viewport: HTMLElement) {
  const bounds = image.getBoundingClientRect();
  if (bounds.width <= 0 || bounds.height <= 0) return false;
  const screen = viewport.getBoundingClientRect();
  if (bounds.top >= screen.bottom || bounds.bottom <= screen.top || bounds.left >= screen.right || bounds.right <= screen.left) return false;
  for (let clip = image.parentElement?.closest('.framework-flow-region'); clip; clip = clip.parentElement?.closest('.framework-flow-region')) {
    const rect = clip.getBoundingClientRect();
    if (bounds.top >= rect.bottom || bounds.bottom <= rect.top || bounds.left >= rect.right || bounds.right <= rect.left) return false;
  }
  return true;
}

async function waitForImage(image: HTMLImageElement, signal: AbortSignal): Promise<void> {
  image.loading = 'eager';
  await prepareFrameworkImage(image);
  signal.throwIfAborted();
  if (typeof image.decode === 'function') return image.decode();
  if (image.complete) return image.naturalWidth ? Promise.resolve() : Promise.reject(new Error('Theme image unavailable.'));
  return new Promise((resolve, reject) => {
    image.addEventListener('load', () => resolve(), { once: true, signal });
    image.addEventListener('error', () => reject(new Error('Theme image unavailable.')), { once: true, signal });
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function useVerifiedFont(document: ThemeFrameworkDocument, family: string | undefined) {
  const session = useContext(FrameworkAssetSession);
  const id = useId();
  const name = `OrbisFramework${id.replace(/[^a-zA-Z0-9]/g, '')}`;
  const [settled, setSettled] = useState<{ key: string; ready: boolean } | null>(null);
  const asset = document.assets.find((item) => item.kind === 'font' && item.id === family);
  const key = `${document.id}@${document.version}/${asset?.sha256}`;

  useEffect(() => {
    if (!asset) return;
    const fonts = window.document.fonts;
    if (!fonts || typeof FontFace !== 'function') {
      setSettled({ key, ready: false });
      return;
    }
    const controller = new AbortController();
    let face: FontFace | undefined;
    void fetchFrameworkAsset(document, asset, controller.signal, session)
      .then(async (blob) => {
        const bytes = await blob.arrayBuffer();
        controller.signal.throwIfAborted();
        face = new FontFace(name, bytes);
        const loaded = await face.load();
        if (controller.signal.aborted) return;
        fonts.add(loaded);
        setSettled({ key, ready: true });
      })
      .catch(() => {
        if (!controller.signal.aborted) setSettled({ key, ready: false });
      });
    return () => {
      controller.abort();
      if (face) fonts.delete(face);
    };
  }, [asset, document, key, name, session]);

  if (!asset) return { ready: true, failed: false, name: undefined };
  return { ready: settled?.key === key && settled.ready, failed: settled?.key === key && !settled.ready, name };
}

export function FrameworkRenderer({
  document,
  values,
  mode,
  textScale,
  reducedMotion,
  measureCore,
  bindings,
  fallback,
  pending,
  className,
  requiredCore,
  onReady,
  deferImages,
  onPresentation,
}: Props) {
  const viewport = useRef<HTMLDivElement | null>(null);
  const meter = useRef<HTMLDivElement | null>(null);
  const insets = useRef<HTMLDivElement | null>(null);
  const [layout, setLayout] = useState<{ document: ThemeFrameworkDocument; projection: FrameworkProjection | null } | null>(null);
  const [failedAsset, setFailedAsset] = useState<ThemeFrameworkDocument | null>(null);
  const [paintedVersion, setPaintedVersion] = useState('');
  const version = `${document.id}@${document.version}`;
  const presented = useRef<FrameworkShellPalette | null>(null);
  const onAssetError = useCallback(() => setFailedAsset(document), [document]);
  const computed = useMemo(() => {
    try {
      const tokens = renderTokens(resolveThemeFrameworkTokens(document, values, { mode, textScale, reducedMotion }));
      const icons = Object.fromEntries(
        frameworkActionIds.flatMap((role) => {
          if (!document.icons.some((entry) => entry.role === role)) return [];
          const selected = resolveThemeFrameworkIcon(document, role, mode, values);
          return selected.source === 'asset' ? [[role, selected.asset]] : [];
        }),
      );
      return { tokens, icons };
    } catch {
      return null;
    }
  }, [document, values, mode, textScale, reducedMotion]);
  const font = useVerifiedFont(document, computed?.tokens.typography.family);
  const palette = useMemo<FrameworkShellPalette | null>(() => {
    if (!computed) return null;
    const { colours, backgroundInk, typography, shape } = computed.tokens;
    return {
      colours,
      backgroundInk,
      shape,
      variants: frameworkVariantTokens(document.components),
      font: frameworkFontFamily(typography.family, font.name),
    };
  }, [computed, document.components, font.name]);

  useLayoutEffect(() => {
    const element = viewport.current;
    const measurement = meter.current;
    const safeArea = insets.current;
    if (!element || !measurement || !safeArea || !computed || !font.ready || failedAsset === document) return;
    const textMeter = createFrameworkMeter(measurement, font.name);
    let frame = 0;
    function measure() {
      if (!element || !measurement || !safeArea) return;
      const { clientWidth: width, clientHeight: height } = element;
      const safe = window.getComputedStyle(safeArea);
      try {
        const projection = resolveThemeFrameworkLayout(document, values, {
          width,
          height,
          textScale,
          mode,
          safeInsets: {
            top: Number.parseFloat(safe.paddingTop),
            right: Number.parseFloat(safe.paddingRight),
            bottom: Number.parseFloat(safe.paddingBottom),
            left: Number.parseFloat(safe.paddingLeft),
          },
          measureText: textMeter.forProjection(measurement.closest('[lang]')?.getAttribute('lang') ?? null, window.devicePixelRatio),
          measureCore,
        });
        setLayout({ document, projection });
      } catch {
        setLayout({ document, projection: null });
      }
    }
    function schedule() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    }
    function fontsChanged() {
      textMeter.clear();
      schedule();
    }
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    observer?.observe(element);
    window.addEventListener('resize', schedule);
    window.document.fonts?.addEventListener?.('loadingdone', fontsChanged);
    window.document.fonts?.addEventListener?.('loadingerror', fontsChanged);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', schedule);
      window.document.fonts?.removeEventListener?.('loadingdone', fontsChanged);
      window.document.fonts?.removeEventListener?.('loadingerror', fontsChanged);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [document, values, textScale, mode, computed, font.ready, font.name, measureCore, failedAsset]);

  const current = layout?.document === document ? layout : null;
  const projected = current?.projection;
  const missingCore = projected && requiredCore?.some((id) => !projected.nodes.some((node) => node.id === id));
  const rejected = Boolean(!computed || font.failed || failedAsset === document || (current && projected?.status !== 'resolved') || missingCore);
  const waiting = !font.ready || !current;
  useLayoutEffect(() => {
    if (!onPresentation || !projected || waiting || rejected || paintedVersion !== version) return;
    const root = window.document.documentElement;
    applyFrameworkOverlayRegions(root, frameworkOverlayRegions(projected));
    return () => applyFrameworkOverlayRegions(root);
  }, [onPresentation, projected, waiting, rejected, paintedVersion, version]);
  useLayoutEffect(() => {
    const target = viewport.current;
    if ((!onReady && !onPresentation) || !target) return;
    if (rejected) {
      presented.current = null;
      onPresentation?.(null);
      onReady?.();
      return;
    }
    if (waiting || !projected || !palette) return;
    const publish = () => {
      if (presented.current !== palette) {
        presented.current = palette;
        onPresentation?.(palette);
        if (onPresentation) setPaintedVersion(version);
      }
      onReady?.();
    };
    if (presented.current === palette) {
      publish();
      return;
    }
    const images = [...target.querySelectorAll<HTMLImageElement>('img[data-framework-asset]')].filter((image) => isVisibleImage(image, target));
    if (!images.length) {
      publish();
      return;
    }
    const controller = new AbortController();
    void Promise.all(images.map((image) => waitForImage(image, controller.signal))).then(
      () => {
        if (!controller.signal.aborted) publish();
      },
      () => {
        if (!controller.signal.aborted) onAssetError();
      },
    );
    return () => controller.abort();
  }, [onReady, onPresentation, rejected, waiting, projected, palette, onAssetError, version]);
  return (
    <div ref={viewport} className={className ? `framework-renderer ${className}` : 'framework-renderer'}>
      <div ref={meter} className="framework-layout-meter" aria-hidden="true" />
      <div ref={insets} className="framework-renderer-insets" aria-hidden="true" />
      {rejected ? (
        fallback
      ) : waiting ? (
        pending === undefined ? (
          fallback
        ) : (
          pending
        )
      ) : computed && current.projection ? (
        <FrameworkLayoutView
          document={document}
          values={values}
          projection={current.projection}
          tokens={computed.tokens}
          verifiedFont={font.name}
          textScale={textScale}
          deferImages={deferImages}
          staging={Boolean(onPresentation && paintedVersion !== version)}
          bindings={{ ...bindings, icons: computed.icons, onAssetError }}
        />
      ) : (
        fallback
      )}
    </div>
  );
}
