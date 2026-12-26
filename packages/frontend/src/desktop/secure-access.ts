import { secureAccessOrigin } from '@runtipi/common/schemas/addresses';
export { secureAccessOrigin };
import { readBoundedText, sendJson } from '@/lib/dashboard-json';
const applicationPath = /^\/(?:dashboard|apps|app-store|monitor|updates|settings|tasks)(?:[/?#]|$)/;

export function safeReturnTo(value: string | null): string | null {
  if (
    !value ||
    value.length > 2048 ||
    [...value].some((character) => character.charCodeAt(0) <= 32 || character === '\\') ||
    !applicationPath.test(value)
  )
    return null;
  try {
    const target = new URL(value, 'https://orbis.invalid');
    return target.origin === 'https://orbis.invalid' && applicationPath.test(target.pathname) ? target.pathname + target.search + target.hash : null;
  } catch {
    return null;
  }
}

export const secureAccessPath = '/settings?tab=security&secure_setup=1';
export const secureAccessEntryPath = `/login?${new URLSearchParams({ return_to: secureAccessPath })}`;

export function publicSecureAccessOrigin(hostname: unknown, sslPort: unknown = 443): string | null {
  const origin = secureAccessOrigin(hostname, sslPort);
  if (!origin) return null;
  const host = new URL(origin).hostname;
  const localOrReservedHost = /(?:^|\.)(?:local|localhost|lan|home|internal|test|invalid|example|onion|home\.arpa|example\.(?:com|net|org))$/;
  return localOrReservedHost.test(host) ? null : origin;
}

export async function readLocalCertificate(signal: AbortSignal): Promise<Blob> {
  const response = await sendJson('/api/system/certificate', { signal });
  if (!response.ok) throw new Error('The local certificate is not available. Check certificate setup on the server, then try again.');
  const content = await readBoundedText(response, 65_536, 'The public certificate exceeds the download limit.');
  const certificate = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
  const blocks = content.match(certificate);
  if (!blocks?.length || blocks.length > 16 || content.replace(certificate, '').trim() || /PRIVATE KEY/.test(content))
    throw new Error('The server did not return a usable public certificate. No file was downloaded.');
  return new Blob([content], { type: 'application/x-pem-file' });
}

export const httpsSettingsPath = '/settings?tab=https';
export const httpsSetupVisible = (protocol: string) => protocol === 'http:';
export const hasHttpsConnection = (protocol: string, secureContext: boolean) => protocol === 'https:' && secureContext;
