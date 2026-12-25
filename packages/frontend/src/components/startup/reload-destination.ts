export function reloadDestination({
  navigationType,
  pathname,
  authenticated,
  restorationIdle,
  authHandoff = false,
}: {
  navigationType: string | undefined;
  pathname: string;
  authenticated: boolean;
  restorationIdle: boolean;
  authHandoff?: boolean;
}) {
  if (navigationType !== 'reload' || !authenticated || !restorationIdle || authHandoff || pathname === '/dashboard') return null;
  // A paired app exists only at its own address: it has no window of this desktop to come back to.
  if (pathname.startsWith('/apps/servers/')) return null;
  return /^\/(monitor|updates|tasks|time-machine|settings|apps|app-store)(\/|$)/.test(pathname) ? '/dashboard' : null;
}
