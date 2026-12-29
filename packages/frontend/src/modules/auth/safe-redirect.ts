import { isTailscaleHostname } from '@/desktop/platform-access';

export const isSafeRedirect = (url: string, here: Pick<Location, 'hostname' | 'origin' | 'protocol'> = window.location) => {
  try {
    const redirectUrl = new URL(url);
    const dashboard = here.hostname;
    if (!['http:', 'https:'].includes(redirectUrl.protocol) || redirectUrl.username || redirectUrl.password) return false;
    if (isTailscaleHostname(dashboard) || isTailscaleHostname(redirectUrl.hostname)) {
      // This only selects the sign-in handoff. The server authorizes the exact
      // installed app origin before issuing a redirect or an app session.
      return (
        here.protocol === 'https:' &&
        redirectUrl.protocol === 'https:' &&
        isTailscaleHostname(dashboard) &&
        isTailscaleHostname(redirectUrl.hostname) &&
        redirectUrl.origin !== here.origin &&
        (dashboard === redirectUrl.hostname || dashboard.split('.').slice(1).join('.') === redirectUrl.hostname.split('.').slice(1).join('.'))
      );
    }
    return redirectUrl.hostname.endsWith(`.${dashboard}`);
  } catch {
    return false;
  }
};
