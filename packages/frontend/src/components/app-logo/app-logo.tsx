import clsx from 'clsx';
import { memo, useState } from 'react';
import './app-logo.css';

const loadedLogos = new Set<string>();
const failedLogos = new Map<string, number>();
const fallbackLogo = '/app-not-found.jpg';

const rememberLogo = (source: string) => {
  failedLogos.delete(source);
  if (loadedLogos.size >= 512) loadedLogos.delete(loadedLogos.values().next().value ?? '');
  loadedLogos.add(source);
};

const failedRecently = (source: string) => (failedLogos.get(source) ?? 0) > Date.now();
const rememberFailure = (source: string) => {
  if (!source.startsWith('/api/marketplace/apps/')) return;
  loadedLogos.delete(source);
  if (failedLogos.size >= 512) failedLogos.delete(failedLogos.keys().next().value ?? '');
  failedLogos.set(source, Date.now() + 15_000);
};

function appLogoSource(urn?: string) {
  return urn ? `/api/marketplace/apps/${encodeURIComponent(urn)}/image` : fallbackLogo;
}

const warmingLogos = new Map<string, HTMLImageElement>();

export function preloadAppLogos(urns: string[], priority: 'auto' | 'low' = 'auto') {
  for (const urn of urns.slice(0, 12)) {
    const source = appLogoSource(urn);
    if (loadedLogos.has(source) || failedRecently(source) || warmingLogos.has(source) || warmingLogos.size >= 12) continue;
    const image = new Image();
    image.fetchPriority = priority;
    image.decoding = 'async';
    warmingLogos.set(source, image);
    const finished = () => warmingLogos.delete(source);
    image.onerror = () => {
      rememberFailure(source);
      finished();
    };
    image.onload = () => {
      rememberLogo(source);
      finished();
    };
    image.src = source;
  }
}

type AppLogoProps = {
  urn?: string;
  url?: string;
  size?: number;
  className?: string;
  alt?: string;
  placeholder?: boolean;
  loading?: 'eager' | 'lazy';
  startupOptional?: boolean;
};
export const AppLogo = memo(function AppLogo({ urn, url, size = 80, className = '', alt = '', loading, startupOptional = false }: AppLogoProps) {
  const logoUrl = url || appLogoSource(urn);
  const [failed, setFailed] = useState<string | null>(() => (failedRecently(logoUrl) ? logoUrl : null));

  const source = failed === logoUrl ? fallbackLogo : logoUrl;
  const prepared = loadedLogos.has(source);
  return (
    <img
      className={clsx('app-logo', 'drop-shadow', className)}
      src={source}
      width={size}
      height={size}
      alt={alt}
      decoding={prepared ? 'sync' : 'async'}
      loading={loading ?? (prepared ? 'eager' : 'lazy')}
      data-startup-optional={startupOptional || undefined}
      draggable={false}
      style={{ width: `var(--app-logo-size, ${size}px)`, height: `var(--app-logo-size, ${size}px)`, minWidth: `var(--app-logo-size, ${size}px)` }}
      onLoad={() => rememberLogo(source)}
      onError={() => {
        if (source === fallbackLogo) return;
        rememberFailure(source);
        setFailed(source);
      }}
    />
  );
});
