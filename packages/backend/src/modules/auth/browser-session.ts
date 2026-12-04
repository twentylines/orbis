import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const BROWSER_SESSION_TRANSPORT_HEADER = 'x-orbis-session-transport';
export const BROWSER_SESSION_RESPONSE_HEADER = 'x-orbis-session-authorization';
export const BROWSER_SESSION_TRANSPORT = 'authorization-v1';
const BROWSER_SESSION_MS = 24 * 60 * 60 * 1000;

const BROWSER_SESSION = /^OrbisSession ([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.([A-Za-z0-9_-]{43})$/;
const SESSION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type BrowserSession = {
  sessionId: string;
  proof: string;
};

function canonicalOrigin(value: string | undefined) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value ? value : undefined;
  } catch {
    return undefined;
  }
}

function digest(proof: string) {
  return createHash('sha256').update(proof).digest();
}

export function issueBrowserSession(sessionId: string, origin: string, now = Date.now()) {
  if (!SESSION_ID.test(sessionId) || !canonicalOrigin(origin)) {
    throw new Error('Browser session requires a canonical dashboard origin');
  }
  const proof = randomBytes(32).toString('base64url');
  return {
    authorization: `OrbisSession ${sessionId}.${proof}`,
    record: JSON.stringify({ origin, digest: digest(proof).toString('hex'), expiresAt: now + BROWSER_SESSION_MS }),
  };
}

export function parseBrowserSession(header: string | undefined): BrowserSession | undefined {
  if (typeof header !== 'string') return undefined;
  const match = BROWSER_SESSION.exec(header);
  if (!match?.[1] || !match[2]) return undefined;
  return { sessionId: match[1], proof: match[2] };
}

export function browserSessionMatches(session: BrowserSession, origin: string | undefined, stored: string | undefined, now = Date.now()) {
  if (!canonicalOrigin(origin)) return false;
  const record = readActiveRecord(stored, now);
  return !!record && record.origin === origin && timingSafeEqual(digest(session.proof), Buffer.from(record.digest, 'hex'));
}

function readActiveRecord(stored: string | undefined, now: number) {
  if (typeof stored !== 'string' || stored.length > 4096) return undefined;
  try {
    const record: unknown = JSON.parse(stored);
    if (!record || typeof record !== 'object' || !('origin' in record) || typeof record.origin !== 'string' || !canonicalOrigin(record.origin))
      return undefined;
    if (!('expiresAt' in record) || typeof record.expiresAt !== 'number' || !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= now)
      return undefined;
    if (!('digest' in record) || typeof record.digest !== 'string' || !/^[a-f0-9]{64}$/.test(record.digest)) return undefined;
    return { origin: record.origin, digest: record.digest };
  } catch {
    return undefined;
  }
}

export function readForwardAuthAccount(cache: { get(key: string): string | undefined }, sessionId: string) {
  if (!SESSION_ID.test(sessionId) || !readActiveRecord(cache.get(`browser-session:${sessionId}`), Date.now())) return undefined;
  const accountId = Number(cache.get(`session:${sessionId}`));
  return Number.isSafeInteger(accountId) && accountId > 0 ? accountId : undefined;
}

export function readBrowserSession(cache: { get(key: string): string | undefined }, header: string | undefined, origin: string | undefined) {
  const session = parseBrowserSession(header);
  if (!session || !browserSessionMatches(session, origin, cache.get(`browser-session:${session.sessionId}`))) return undefined;
  const accountId = Number(cache.get(`session:${session.sessionId}`));
  return Number.isSafeInteger(accountId) && accountId > 0 ? { sessionId: session.sessionId, userId: accountId } : undefined;
}
