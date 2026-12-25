import { IconAlertCircle, IconReload } from '@tabler/icons-react';
import { Button } from '../ui/Button';
import { readCachedDesktopPreferences } from '@/desktop/preferences';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { useResolvedColourMode } from '@/desktop/colour-mode';
import { useEffect, type PropsWithChildren } from 'react';
import { useStartupReady } from '../startup/startup-boundary';

type ErrorPageProps = {
  onReset: () => void;
  error: unknown;
};

export function retryErrorPage(onReset: () => void, location: Pick<Location, 'reload'> = window.location) {
  try {
    onReset();
  } finally {
    location.reload();
  }
}

export const FallbackSurface = ({ children }: PropsWithChildren) => {
  useStartupReady(true);
  useEffect(() => publishThemeSound('dialog.error'), []);
  const preferences = readCachedDesktopPreferences();
  const resolvedMode = useResolvedColourMode(preferences.mode);
  return (
    <div
      part="desktop"
      className="desktop desktop-fallback orbis-theme"
      data-desktop-mode={resolvedMode}
      data-desktop-preset={preferences.preset}
      data-desktop-wallpaper={preferences.wallpaper}
    >
      <div className="desktop-fallback-panel">{children}</div>
    </div>
  );
};

export const ErrorPage = ({ error, onReset }: ErrorPageProps) => {
  const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message.trim() : '';
  return (
    <FallbackSurface>
      <section part="section" className="orbis-error" aria-labelledby="orbis-error-title">
        <span className="orbis-error-icon" aria-hidden="true">
          <IconAlertCircle size={24} stroke={1.7} />
        </span>
        <div className="orbis-error-copy">
          <h1 part="section.title" id="orbis-error-title">
            Unable to load this page
          </h1>
          <p>Retry to reload this page.</p>
        </div>
        <div className="orbis-error-actions">
          <Button intent="primary" onClick={() => retryErrorPage(onReset)}>
            <IconReload size={18} aria-hidden="true" />
            Retry
          </Button>
        </div>
        <section className="orbis-error-details" aria-label="Error details">
          <dl part="facts">
            <dt part="facts.name">Page</dt>
            <dd part="facts.value">{typeof window === 'undefined' ? '/' : window.location.pathname}</dd>
            <dt part="facts.name">Error</dt>
            <dd part="facts.value">{message || 'No error details were returned.'}</dd>
          </dl>
        </section>
      </section>
    </FallbackSurface>
  );
};
