import { IconAlertCircle, IconReload } from '@tabler/icons-react';
import { Button } from '../ui/Button';
import { readCachedDesktopPreferences } from '@/desktop/preferences';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { useResolvedColourMode } from '@/desktop/colour-mode';
import { useEffect, type ReactNode } from 'react';
import { DesktopWallpaper } from '@/desktop/wallpaper';
import { useLook } from '@/modules/themes/active-look';
import { ThemeBox, useThemed } from '@/modules/themes/theme-box';
import { useStartupReady } from '../startup/startup-boundary';
import { useBodyMark } from '@/lib/body-mark';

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

type Problem = {
  title: string;
  text: string;
  /** What technical help needs to know. */
  details?: ReactNode;
  /** What somebody can do now. */
  children: ReactNode;
};

/** Stands in place of the whole workspace, in the box of the theme or in the panel of Orbis. */
export const FallbackSurface = ({ title, text, details, children }: Problem) => {
  useStartupReady(true);
  useBodyMark('orbis-theme');
  useEffect(() => publishThemeSound('dialog.error'), []);
  const preferences = readCachedDesktopPreferences();
  const resolvedMode = useResolvedColourMode(preferences.mode);
  const hasPicture = useLook()?.theme?.wallpaper !== undefined;
  if (useThemed())
    return (
      <div part="desktop" className="desktop orbis-theme theme-box-ground" data-desktop-mode={resolvedMode}>
        {hasPicture ? <DesktopWallpaper /> : null}
        <ThemeBox title={title} text={text}>
          <div className="theme-box-answers">
            {details}
            <div className="theme-box-row">{children}</div>
          </div>
        </ThemeBox>
      </div>
    );
  return (
    <div
      part="desktop"
      className="desktop desktop-fallback orbis-theme"
      data-desktop-mode={resolvedMode}
      data-desktop-preset={preferences.preset}
      data-desktop-wallpaper={preferences.wallpaper}
    >
      <div className="desktop-fallback-panel">
        {details ? (
          <section part="section" className="orbis-error" aria-labelledby="orbis-error-title">
            <span className="orbis-error-icon" aria-hidden="true">
              <IconAlertCircle size={24} stroke={1.7} />
            </span>
            <div className="orbis-error-copy">
              <h1 part="section.title" id="orbis-error-title">
                {title}
              </h1>
              <p>{text}</p>
            </div>
            <div className="orbis-error-actions">{children}</div>
            <section className="orbis-error-details" aria-label="Error details">
              {details}
            </section>
          </section>
        ) : (
          <>
            <h1>{title}</h1>
            <p>{text}</p>
            {children}
          </>
        )}
      </div>
    </div>
  );
};

export const ErrorPage = ({ error, onReset }: ErrorPageProps) => {
  const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message.trim() : '';
  return (
    <FallbackSurface
      title="Unable to load this page"
      text="Retry to reload this page."
      details={
        <dl part="facts">
          <dt part="facts.name">Page</dt>
          <dd part="facts.value">{typeof window === 'undefined' ? '/' : window.location.pathname}</dd>
          <dt part="facts.name">Error</dt>
          <dd part="facts.value">{message || 'No error details were returned.'}</dd>
        </dl>
      }
    >
      <Button intent="primary" onClick={() => retryErrorPage(onReset)}>
        <IconReload size={18} aria-hidden="true" />
        Retry
      </Button>
    </FallbackSurface>
  );
};
