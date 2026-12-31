import { prepareStartupData } from './lib/startup-data';
import { readServerPreferencesEarly } from './desktop/preferences';
import { useEffect } from 'react';
import { OrbisToaster } from './components/notifications/orbis-toaster';
import { Links, Meta, Outlet, Scripts, ScrollRestoration, isRouteErrorResponse, redirect } from 'react-router';
import type { Route } from './+types/root';
import { prepareAuthRedirect, routeSession, type SessionSeed } from './lib/route-session';
import './api-client-config';
import stylesheet from './app.css?url';
import controls from './styles/controls.css?url';
import core from './styles/core.css?url';
import { Providers } from './components/providers/providers';
import { FallbackSurface } from './components/error/error-page';
import { ConfirmationDialog } from './desktop/confirmation';
import { useStartupReady } from './components/startup/startup-boundary';
import { appearanceBootstrap, readCachedAppearance } from './desktop/appearance-cache';
import { resolveColourMode, readSystemColourMode } from './desktop/colour-mode';
import { sessionExitBootstrap } from './desktop/session-motion';
import { coreUpdateIsPending } from './desktop/host-update-watch';
import { networkIsChanging } from './modules/settings/helpers/network-change';
import { claimPreloadRetry } from './components/startup/preload-retry';
import { interruptedOpening, reloadDestination } from './components/startup/reload-destination';
import { recoverNavigation } from './components/startup/navigation-recovery';
import { carriedHomeBootstrap } from './components/startup/carried-home';
import { starSkyBootstrap } from './components/startup/star-sky';
import { startupViewportBootstrap } from './components/startup/startup-surface';
import { OperationBoundary } from './components/recovery-progress/operation-boundary';
import { useShutdown } from './lib/shutdown';
import { SentinelShutdown } from './modules/settings/containers/sentinel-shutdown';
import { OpenInWindow, opensInWindow } from './modules/themes/first-address';
import { openPages } from './desktop/open-pages';
import { readFirstLook } from './modules/themes/theme-choice';
import { hasDashboardSessionAuthorization } from './lib/dashboard-session-transport';
import { firstScreenBootstrap, settleFirstScreen } from './modules/themes/first-screen/first-screen';
import { SessionCoverHost } from './modules/themes/session/session-cover-host';
import { watchSuspension } from './lib/suspension';
import { restoreFlies } from './components/recovery-progress/restore-hold';
import { quietLinks } from './lib/quiet-links';
import { loadOperationStatus } from './components/recovery-progress/operation-status';
import { operationPrepaintBootstrap } from './components/recovery-progress/operation-continuity';

export const links: Route.LinksFunction = () => [
  { rel: 'preload', href: '/fonts/source-sans-3-variable.woff2', as: 'font', type: 'font/woff2', crossOrigin: 'anonymous' },
  { rel: 'stylesheet', href: core },
  { rel: 'stylesheet', href: stylesheet },
  { rel: 'icon', type: 'image/svg+xml', href: '/icons/orbis.svg?v=c1eb491eafa0' },
  { rel: 'apple-touch-icon', sizes: '180x180', href: '/icons/apple-touch-icon.png?v=c1eb491eafa0' },
  { rel: 'manifest', href: '/icons/site.webmanifest?v=c1eb491eafa0' },
];

const isAuthOrRecoveryPath = (pathname: string) => /^\/(?:login|register|reset-password|recovery)(?:\/|$)/.test(pathname);

let navigationRecoveryChecked = false;
let interrupted: boolean | undefined;
let reloadDestinationChecked = false;
// Only a cold redirect to Home skips the loader's normal auth read.
let homeSeed: SessionSeed | undefined;

// The font is optional: text shown before it arrives keeps the system font for the whole visit.
const interfaceFont = () =>
  Promise.race([document.fonts?.load('1em "Source Sans 3"').catch(() => undefined), new Promise((resolve) => window.setTimeout(resolve, 1500))]);

let recoveredModuleNavigation = false;
export async function clientLoader({ request }: Route.ActionArgs) {
  const url = new URL(request.url);
  const redirected = homeSeed;
  homeSeed = undefined;
  const first = !reloadDestinationChecked;
  const navigationType = first ? (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type : undefined;
  interrupted ??= interruptedOpening(navigationType, url.pathname, window);
  const session = first && !url.pathname.startsWith('/recovery') ? routeSession(request) : undefined;
  session?.catch(() => undefined);
  const firstLook = session && readFirstLook(hasDashboardSessionAuthorization() ? 'mine' : 'sign-in');
  const font = first ? interfaceFont() : undefined;
  const restoration = await loadOperationStatus();
  if (restoration.state !== 'idle' && !['/login', '/reset-password'].includes(url.pathname)) return { restoration };
  if (!navigationRecoveryChecked) {
    navigationRecoveryChecked = true;
    try {
      const destination = recoverNavigation(window.sessionStorage, url.pathname + url.search + url.hash, Date.now(), navigationType === 'reload');
      if (destination) {
        recoveredModuleNavigation = true;
        return redirect(destination);
      }
    } catch {
      // Browser storage is optional; authentication still runs normally.
    }
  }
  // Once the initial destination is settled, Providers owns the desktop's
  // session query. Keep checking operation status without a second auth read.
  if (reloadDestinationChecked && url.pathname !== '/' && !['/login', '/register', '/reset-password'].includes(url.pathname)) {
    return { restoration, initialSession: url.pathname === '/dashboard' ? redirected : undefined };
  }
  const user = await (session ?? routeSession(request));
  request.signal.throwIfAborted();
  if (restoration.state === 'idle' && user.data?.isConfigured) await firstLook?.(user.data.isLoggedIn ? 'mine' : 'sign-in');
  const initialSession = restoration.state === 'idle' && user.data ? { data: user.data, at: Date.now() } : undefined;
  if (restoration.state === 'idle' && !reloadDestinationChecked) {
    reloadDestinationChecked = true;
    const destination = reloadDestination({
      navigationType,
      interrupted,
      pathname: url.pathname,
      authenticated: user.data?.isLoggedIn === true,
      restorationIdle: true,
      authHandoff: recoveredModuleNavigation || url.searchParams.has('redirect_url') || url.searchParams.has('return_to'),
    });
    if (destination) {
      homeSeed = initialSession;
      return redirect(destination);
    }
  }
  if (first && user.data?.isLoggedIn && restoration.state === 'idle' && url.pathname !== '/' && !isAuthOrRecoveryPath(url.pathname)) {
    const early = readServerPreferencesEarly(request.signal);
    await Promise.all([early, prepareStartupData(user.data, url.pathname, request.signal)]);
  }
  if (url.pathname !== '/') {
    await font;
    return { restoration, initialSession };
  }

  if (!user.data) {
    return redirect('/register');
  }

  if (user.data?.isLoggedIn || user.data?.isGuestDashboardEnabled) {
    homeSeed = initialSession;
    return redirect('/dashboard');
  }

  return redirect(prepareAuthRedirect(user.data));
}

export function HydrateFallback() {
  return null;
}

export function Layout({ children }: { children: React.ReactNode }) {
  const shutdown = useShutdown();
  useEffect(() => {
    if (!shutdown) return watchSuspension();
  }, [shutdown]);
  useEffect(() => quietLinks(), []);
  useEffect(settleFirstScreen, []);
  const bootAppearance = typeof window === 'undefined' ? null : readCachedAppearance();
  const appearanceRoot = typeof document === 'undefined' ? null : document.documentElement;
  useEffect(() => {
    const handlePreloadError = (event: Event) => {
      if (shutdown || restoreFlies() || coreUpdateIsPending() || networkIsChanging() || navigator.onLine === false || openPages()) {
        // After a shutdown there is nothing to reload from. The update or network watcher owns the reload; offline and unretried failures reach their error boundary, and so does one beside other windows.
        return;
      }
      try {
        if (claimPreloadRetry(window.sessionStorage, Date.now())) {
          event.preventDefault();
          window.location.reload();
        }
      } catch {
        // Keep the error boundary available when this browser blocks session storage.
      }
    };
    window.addEventListener('vite:preloadError', handlePreloadError);

    return () => {
      window.removeEventListener('vite:preloadError', handlePreloadError);
    };
  }, [shutdown]);

  return (
    <html
      lang="en"
      suppressHydrationWarning
      data-desktop-preset={appearanceRoot?.dataset.desktopPreset ?? bootAppearance?.preset}
      data-desktop-mode={
        appearanceRoot?.dataset.desktopMode ??
        (bootAppearance ? resolveColourMode(bootAppearance.mode, readSystemColourMode() === 'dark') : undefined)
      }
    >
      <head>
        <meta charSet="UTF-8" />
        <title>Orbis</title>
        <style data-orbis-boot-background>{'html{background:#05080e}'}</style>
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Static code validates and consumes only a bounded same-tab operation marker. */}
        <script data-orbis-operation-boot dangerouslySetInnerHTML={{ __html: operationPrepaintBootstrap }} />
        {/* Function serialization varies by build target; retain the prepaint scripts that already ran. */}
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Only static code and a fixed allowlist enter this script. */}
        <script data-orbis-appearance suppressHydrationWarning dangerouslySetInnerHTML={{ __html: appearanceBootstrap }} />
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Static code reads only a timestamp from this tab's session storage. */}
        <script data-orbis-session dangerouslySetInnerHTML={{ __html: sessionExitBootstrap }} />
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Static code draws only markup without scripts and addresses, which it checks before. */}
        <script data-orbis-first-paint suppressHydrationWarning dangerouslySetInnerHTML={{ __html: firstScreenBootstrap }} />
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Static code draws only markup without scripts, which it checks before. */}
        <script data-orbis-carried suppressHydrationWarning dangerouslySetInnerHTML={{ __html: carriedHomeBootstrap }} />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <Meta />
        <Links />
        <link rel="stylesheet" href={controls} />
      </head>
      <body part="session">
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Static code measures the viewport gutter before the loading scene is painted. */}
        <script data-orbis-startup-viewport dangerouslySetInnerHTML={{ __html: startupViewportBootstrap }} />
        <main id="root" tabIndex={-1}>
          {shutdown ? <SentinelShutdown host={shutdown === 'shutdown'} /> : <OperationBoundary>{children}</OperationBoundary>}
          {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Static code draws the night sky of the loading screen. */}
          <script data-orbis-star-sky suppressHydrationWarning dangerouslySetInnerHTML={{ __html: starSkyBootstrap }} />
          <SessionCoverHost />
          <ScrollRestoration />
          <Scripts />
        </main>
      </body>
    </html>
  );
}

export default function App({ loaderData }: Route.ComponentProps) {
  return (
    <Providers initialSession={loaderData && 'initialSession' in loaderData ? loaderData.initialSession : undefined}>
      <OrbisToaster>
        <Outlet />
      </OrbisToaster>
      <ConfirmationDialog />
    </Providers>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return opensInWindow(error) ? <OpenInWindow /> : <PageError error={error} />;
}

function PageError({ error }: { error: unknown }) {
  useStartupReady(true);
  let message = 'Unable to load this page';
  let details = 'Reload the page to try again.';
  let stack: string | undefined;

  if (isRouteErrorResponse(error)) {
    message = error.status === 404 ? 'Page not found' : 'Unable to load this page';
    details = error.status === 404 ? 'The requested page could not be found.' : error.statusText || details;
  } else if (import.meta.env.DEV && error && error instanceof Error) {
    details = error.message;
    stack = error.stack;
  }

  return (
    <FallbackSurface title={message} text={details}>
      <a part="button" href="/dashboard" className="btn btn-primary">
        Open workspace
      </a>
      {stack && (
        <pre className="w-full p-4 overflow-x-auto">
          <code>{stack}</code>
        </pre>
      )}
    </FallbackSurface>
  );
}
