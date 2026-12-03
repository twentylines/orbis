export type ForwardAuthSession = {
  sessionId: string;
  host: string;
  origin?: string;
  appUrn?: string;
};

export const isTailnetHost = (host: string) => host.toLowerCase().replace(/\.$/, '').endsWith('.ts.net');

export function parseForwardAuthUrl(value: unknown) {
  if (typeof value !== 'string' || /[^!-~]|\\/.test(value)) return null;
  const url = URL.parse(value);
  return url && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url : null;
}

export function forwardedAuthOrigin(host: unknown, protocol: unknown) {
  if (typeof host !== 'string' || /[/?#]/.test(host) || (protocol !== 'https' && protocol !== 'http')) return null;
  return parseForwardAuthUrl(`${protocol}://${host}`);
}

export function parseForwardAuthSession(value: string | undefined): ForwardAuthSession | null {
  if (!value) return null;
  try {
    const session = JSON.parse(value) as Partial<ForwardAuthSession>;
    if (typeof session.sessionId !== 'string' || !session.sessionId || typeof session.host !== 'string' || !session.host) return null;
    if (session.origin === undefined) return { sessionId: session.sessionId, host: session.host.toLowerCase() };
    const url = parseForwardAuthUrl(session.origin);
    if (
      !url ||
      url.protocol !== 'https:' ||
      url.origin !== session.origin ||
      url.hostname !== session.host ||
      !isTailnetHost(url.hostname) ||
      typeof session.appUrn !== 'string' ||
      !session.appUrn
    )
      return null;
    return { sessionId: session.sessionId, host: session.host, origin: session.origin, appUrn: session.appUrn };
  } catch {
    return null;
  }
}

export function forwardAuthSessionMatches(session: ForwardAuthSession, target: URL) {
  if (session.host !== target.hostname) return false;
  return isTailnetHost(target.hostname) ? session.origin === target.origin : session.origin === undefined;
}
