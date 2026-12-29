import clsx from 'clsx';
import { keptFile, useKeptFile } from '@/lib/private-files';
import { memo, useState } from 'react';

const loadedLogos = new Set<string>();
const failedLogos = new Map<string, number>();
const fallbackLogo = '/app-not-found.jpg';
const MAX_LOGO_CACHE = 1024;
const MAX_CONCURRENT_PRELOADS = 6;
const MAX_QUEUED_PRELOADS = 240;

const rememberLogo = (source: string) => {
  failedLogos.delete(source);
  if (loadedLogos.size >= MAX_LOGO_CACHE) loadedLogos.delete(loadedLogos.values().next().value ?? '');
  loadedLogos.add(source);
};

const failedRecently = (source: string) => (failedLogos.get(source) ?? 0) > Date.now();
const rememberFailure = (source: string) => {
  if (!source.startsWith('/api/marketplace/apps/')) return;
  loadedLogos.delete(source);
  if (failedLogos.size >= MAX_LOGO_CACHE) failedLogos.delete(failedLogos.keys().next().value ?? '');
  failedLogos.set(source, Date.now() + 15_000);
};

function appLogoSource(urn?: string) {
  return urn ? `/api/marketplace/apps/${encodeURIComponent(urn)}/image` : fallbackLogo;
}

const warmingLogos = new Map<string, HTMLImageElement>();
const preloadQueue: Array<{ source: string; priority: 'auto' | 'low' }> = [];
const queuedSources = new Set<string>();

function drainLogoPreloadQueue() {
  while (warmingLogos.size < MAX_CONCURRENT_PRELOADS && preloadQueue.length > 0) {
    const next = preloadQueue.shift();
    if (!next) break;
    queuedSources.delete(next.source);
    if (loadedLogos.has(next.source) || failedRecently(next.source) || warmingLogos.has(next.source)) continue;
    const image = new Image();
    image.fetchPriority = next.priority;
    image.decoding = 'async';
    warmingLogos.set(next.source, image);
    const finish = () => {
      warmingLogos.delete(next.source);
      drainLogoPreloadQueue();
    };
    image.onerror = () => {
      rememberFailure(next.source);
      finish();
    };
    image.onload = () => {
      const decode = typeof image.decode === 'function' ? image.decode().catch(() => undefined) : Promise.resolve();
      void decode.finally(() => {
        rememberLogo(next.source);
        finish();
      });
    };
    image.src = next.source;
  }
}

export function preloadAppLogos(urns: string[], priority: 'auto' | 'low' = 'auto') {
  if (typeof Image === 'undefined') return;
  if (priority === 'low') {
    for (let index = preloadQueue.length - 1; index >= 0; index--) {
      const item = preloadQueue[index];
      if (item?.priority === 'low') {
        queuedSources.delete(item.source);
        preloadQueue.splice(index, 1);
      }
    }
  }
  const incoming: Array<{ source: string; priority: 'auto' | 'low' }> = [];
  for (const urn of urns) {
    if (preloadQueue.length + incoming.length >= MAX_QUEUED_PRELOADS) break;
    const source = appLogoSource(urn);
    if (loadedLogos.has(source) || failedRecently(source) || warmingLogos.has(source) || queuedSources.has(source)) continue;
    queuedSources.add(source);
    incoming.push({ source, priority });
  }
  if (priority === 'auto') preloadQueue.unshift(...incoming);
  else preloadQueue.push(...incoming);
  drainLogoPreloadQueue();
}

type AppLogoProps = {
  urn?: string;
  url?: string;
  size?: number;
  className?: string;
  /** Class names out of a template of a widget or theme. They may give it another size. */
  own?: string;
  alt?: string;
  placeholder?: boolean;
  loading?: 'eager' | 'lazy';
  startupOptional?: boolean;
  part?: string;
};
/** Pictures of a paired server are read with the sign-in of this one. */
const needsSignIn = (url: string | undefined): url is string => url?.startsWith('/api/cluster/servers/') === true;

function PairedLogo({ url, ...props }: AppLogoProps & { url: string }) {
  return <LogoImage {...props} url={useKeptFile(url) ?? fallbackLogo} kept={url} />;
}

type PictureProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src' | 'alt'> & { src: string };
function PairedPicture({ src, ...props }: PictureProps) {
  return <img {...props} alt="" src={useKeptFile(src) ?? fallbackLogo} data-kept={src} />;
}
/** The picture of an app without a look of its own, also of an app on a paired server. */
export const AppPicture = ({ src, ...props }: PictureProps) =>
  needsSignIn(src) ? <PairedPicture key={src} {...props} src={src} /> : <img {...props} alt="" src={src} />;

/** Lets a copied picture show an app, also one of a paired server. */
export function pictureApp(image: HTMLImageElement, url: string) {
  if (needsSignIn(url)) {
    image.dataset.kept = url;
    image.src = keptFile(url) ?? fallbackLogo;
  } else image.src = url;
}

export const AppLogo = memo(function AppLogo(props: AppLogoProps) {
  const { urn } = props;
  // Lists of a theme name every icon with one word, also that of an app on a paired server.
  const url = props.url ?? (needsSignIn(urn) ? urn : undefined);
  return needsSignIn(url) ? <PairedLogo key={url} {...props} url={url} /> : <LogoImage {...props} />;
});

function LogoImage({
  urn,
  url,
  size = 80,
  className = '',
  own,
  alt = '',
  loading,
  startupOptional = false,
  part,
  kept,
}: AppLogoProps & { kept?: string }) {
  const logoUrl = url || appLogoSource(urn);
  const [failed, setFailed] = useState<string | null>(() => (failedRecently(logoUrl) ? logoUrl : null));

  const source = failed === logoUrl ? fallbackLogo : logoUrl;
  const prepared = loadedLogos.has(source);
  return (
    <img
      part={part}
      className={clsx('app-logo', 'drop-shadow', className)}
      data-own={own || undefined}
      data-kept={kept}
      src={source}
      width={size}
      height={size}
      alt={alt}
      decoding={prepared ? 'sync' : 'async'}
      loading={loading ?? (prepared ? 'eager' : 'lazy')}
      data-startup-optional={startupOptional || undefined}
      draggable={false}
      {...(own
        ? {}
        : {
            style: {
              width: `var(--app-logo-size, ${size}px)`,
              height: `var(--app-logo-size, ${size}px)`,
              minWidth: `var(--app-logo-size, ${size}px)`,
            },
          })}
      onLoad={() => rememberLogo(source)}
      onError={() => {
        if (source === fallbackLogo) return;
        rememberFailure(source);
        setFailed(source);
      }}
    />
  );
}
