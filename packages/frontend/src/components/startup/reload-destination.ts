const pending = 'orbis-opening-route-v1';

export function interruptedOpening(type: string | undefined, pathname: string, browser: Window) {
  try {
    const storage = browser.sessionStorage;
    const previous = storage.getItem(pending);
    storage.removeItem(pending);
    if (type === 'navigate' && desktopRoute(pathname)) {
      // A browser can reload the very first document before the user has interacted with it.
      browser.addEventListener(
        'pagehide',
        (event) => {
          if (event.persisted || browser.performance.now() >= 2000 || browser.navigator.userActivation?.hasBeenActive) return;
          if (browser.location.pathname !== pathname) return;
          try {
            storage.setItem(pending, JSON.stringify({ pathname, at: Date.now() }));
          } catch {
            // Session storage may have become unavailable.
          }
        },
        { once: true },
      );
    }
    if (type !== 'reload' || !previous) return false;
    const entry = JSON.parse(previous);
    const age = Date.now() - entry?.at;
    return entry?.pathname === pathname && typeof entry.at === 'number' && age >= 0 && age < 5000;
  } catch {
    return false;
  }
}

function desktopRoute(pathname: string) {
  return !pathname.startsWith('/apps/servers/') && /^\/(monitor|updates|tasks|time-machine|settings|apps|app-store)(\/|$)/.test(pathname);
}

export function reloadDestination({
  navigationType,
  pathname,
  authenticated,
  restorationIdle,
  authHandoff = false,
  interrupted = false,
}: {
  navigationType: string | undefined;
  pathname: string;
  authenticated: boolean;
  restorationIdle: boolean;
  authHandoff?: boolean;
  interrupted?: boolean;
}) {
  if (navigationType !== 'reload' || !authenticated || !restorationIdle || authHandoff || interrupted) return null;
  return desktopRoute(pathname) ? '/dashboard' : null;
}
