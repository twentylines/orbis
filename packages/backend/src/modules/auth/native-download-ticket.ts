import { createHash, randomBytes } from 'node:crypto';

export const nativeDownloadField = 'orbisDownloadTicket';
const archiveId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const expiresInMs = 30_000;
const maximumTickets = 128;
const appUrn = /^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$/;
const appArchive = /^[a-zA-Z0-9._:-]{0,248}\.tar\.gz$/;
const appBackupPrefix = '/api/backups/';

const archiveRoutes = {
  backup: '/api/system-backups',
  capture: '/api/system-backups/capsules',
  settings: '/api/system-backups/settings-bundles',
} as const;

export function nativeDownloadPath(body: unknown) {
  if (!body || typeof body !== 'object' || !('kind' in body) || !('id' in body) || typeof body.id !== 'string') return;
  if (body.kind === 'app') {
    if (Object.keys(body).length !== 3 || !('urn' in body) || typeof body.urn !== 'string' || body.urn.length > 511) return;
    if (!appUrn.test(body.urn) || !appArchive.test(body.id)) return;
    return `${appBackupPrefix}${body.urn}/${body.id}/download`;
  }
  if (Object.keys(body).length !== 2 || !archiveId.test(body.id)) return;
  if (body.kind !== 'backup' && body.kind !== 'capture' && body.kind !== 'settings') return;
  return `${archiveRoutes[body.kind]}/${body.id}/download`;
}

export function nativeDownloadRequestPath(path: string | undefined) {
  if (!path || path.length > 790 || !path.endsWith('/download')) return;
  if (path.startsWith(appBackupPrefix)) {
    const [urn, id] = path.slice(appBackupPrefix.length, -'/download'.length).split('/');
    return nativeDownloadPath({ kind: 'app', urn, id }) === path ? path : undefined;
  }
  for (const [kind, prefix] of Object.entries(archiveRoutes)) {
    if (!path.startsWith(`${prefix}/`)) continue;
    const id = path.slice(prefix.length + 1, -'/download'.length);
    if (nativeDownloadPath({ kind, id }) === path) return path;
  }
}

export const nativeDownloadRequiresOperator = (path: string) => !path.startsWith(appBackupPrefix);

type Grant = { origin: string; path: string; userId: number; sessionId: string; expiresAt: number };
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

export class NativeDownloadTickets {
  private readonly grants = new Map<string, Grant>();

  issue(grant: Omit<Grant, 'expiresAt'>, now = Date.now()) {
    for (const [key, existing] of this.grants) {
      if (existing.expiresAt <= now) this.grants.delete(key);
    }
    if (this.grants.size >= maximumTickets) return;
    const token = randomBytes(32).toString('base64url');
    this.grants.set(tokenHash(token), { ...grant, expiresAt: now + expiresInMs });
    return token;
  }

  consume(token: unknown, origin: string | undefined, path: string | undefined, now = Date.now()) {
    if (typeof token !== 'string' || !tokenPattern.test(token) || !origin || !path) return;
    const key = tokenHash(token);
    const grant = this.grants.get(key);
    if (!grant) return;
    if (grant.expiresAt <= now) {
      this.grants.delete(key);
      return;
    }
    if (grant.origin !== origin || grant.path !== path) return;
    this.grants.delete(key);
    return grant;
  }
}

export const nativeDownloadTickets = new NativeDownloadTickets();
