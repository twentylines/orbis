import { randomBytes } from 'node:crypto';

type Grant = { userId: number; method: string; path: string; expires: number };

const expiresInMs = 10_000;
const maximum = 256;
const grants = new Map<string, Grant>();

/** Lets one tool call reach one route of this same process, once. */
export const agentTickets = {
  issue(userId: number, method: string, path: string) {
    const now = Date.now();
    for (const [token, grant] of grants) if (grant.expires <= now) grants.delete(token);
    if (grants.size >= maximum) throw new Error('Too many AI requests are waiting. Try again shortly.');
    const token = randomBytes(32).toString('base64url');
    grants.set(token, { userId, method, path, expires: now + expiresInMs });
    return `OrbisAgent ${token}`;
  },

  consume(header: string, method: string, path: string) {
    const token = header.slice('OrbisAgent '.length);
    const grant = grants.get(token);
    grants.delete(token);
    return grant && grant.expires > Date.now() && grant.method === method && grant.path === path ? grant.userId : undefined;
  },
};
