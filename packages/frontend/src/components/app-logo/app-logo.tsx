import clsx from 'clsx';
import { memo, useState } from 'react';
import './app-logo.css';

const loadedLogos = new Set<string>();
const rememberLogo = (source: string) => {
  if (loadedLogos.size >= 512) loadedLogos.delete(loadedLogos.values().next().value ?? '');
  loadedLogos.add(source);
};

function appLogoSource(urn?: string) {
  return urn ? `/api/marketplace/apps/${encodeURIComponent(urn)}/image` : '/app-not-found.jpg';
}

const warmingLogos = new Map<string, HTMLImageElement>();

export function preloadAppLogos(urns: string[], priority: 'auto' | 'low' = 'auto') {
  for (const urn of urns.slice(0, 12)) {
    const source = appLogoSource(urn);
    if (loadedLogos.has(source) || warmingLogos.has(source) || warmingLogos.size >= 12) continue;
    const image = new Image();
    image.fetchPriority = priority;
    image.decoding = 'async';
    warmingLogos.set(source, image);
    const finished = () => warmingLogos.delete(source);
    image.onerror = finished;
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
export const AppLogo = memo(function AppLogo({
  urn,
  url,
  size = 80,
  className = '',
  alt = '',
  loading = 'lazy',
  startupOptional = false,
}: AppLogoProps) {
  const logoUrl = url || appLogoSource(urn);
  const [failed, setFailed] = useState<string | null>(null);

  const source = failed === logoUrl ? '/app-not-found.jpg' : logoUrl;
  return (
    <img
      className={clsx('app-logo', 'drop-shadow', className)}
      src={source}
      width={size}
      height={size}
      alt={alt}
      decoding={loadedLogos.has(source) ? 'sync' : 'async'}
      loading={loading}
      data-startup-optional={startupOptional || undefined}
      draggable={false}
      style={{ width: `var(--app-logo-size, ${size}px)`, height: `var(--app-logo-size, ${size}px)`, minWidth: `var(--app-logo-size, ${size}px)` }}
      onLoad={() => rememberLogo(source)}
      onError={() => setFailed(logoUrl)}
    />
  );
});
