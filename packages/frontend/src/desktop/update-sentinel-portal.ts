import type { SentinelRecoveryAccess } from '@/modules/updates/sentinel-status';

const key = 'orbis-update-sentinel-portal-v1';
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

function portalUrl(value: string | null) {
  if (!value || value.length > 531) return null;
  try {
    const url = new URL(value);
    if (
      url.href !== value ||
      url.protocol !== 'https:' ||
      url.pathname !== '/sentinel/recovery/' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      url.port === '0'
    )
      return null;
    return loopback.has(url.hostname) && !loopback.has(window.location.hostname) ? null : url.href;
  } catch {
    return null;
  }
}

export function rememberUpdateSentinel(access: SentinelRecoveryAccess) {
  try {
    const current =
      access.state === 'configured' && access.unitState === 'active' && access.enrollment === 'activated' ? portalUrl(access.portalUrl) : null;
    if (current) sessionStorage.setItem(key, current);
    else if (access.state !== 'unavailable') sessionStorage.removeItem(key);
  } catch {
    // The same-origin maintenance screen works without browser storage.
  }
}

export function readUpdateSentinel() {
  try {
    return portalUrl(sessionStorage.getItem(key));
  } catch {
    return null;
  }
}
