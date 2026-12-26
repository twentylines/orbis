import { randomBytes } from 'node:crypto';
import type { Agent } from './mcp.service';

const longest = 121 * 60_000;
const grants = new Map<string, { agent: Omit<Agent, 'port'>; expires: number }>();

/** Keys that exist only in memory, for as long as one answer is being written. */
export const conversationKeys = {
  issue(agent: Omit<Agent, 'port'>) {
    const key = `orbis_answer_${randomBytes(32).toString('base64url')}`;
    grants.set(key, { agent, expires: Date.now() + longest });
    return { key, revoke: () => void grants.delete(key) };
  },

  revokeAll: () => grants.clear(),

  find(authorization: string | undefined) {
    const grant = grants.get(/^Bearer (\S+)$/i.exec(authorization ?? '')?.[1] ?? '');
    return grant && grant.expires > Date.now() ? grant.agent : undefined;
  },
};
