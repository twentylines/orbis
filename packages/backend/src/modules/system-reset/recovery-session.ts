import { randomBytes } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import type { AuthService } from '../auth/auth.service';

type Operator = Awaited<ReturnType<AuthService['operatorActionContext']>>;
const lifetime = 10 * 60_000;
const grants = new Map<string, { actor: Operator; until: number }>();

export const sameOperator = (a: Operator, b: Operator) =>
  a.userId === b.userId && a.sessionBinding === b.sessionBinding && a.securityBinding === b.securityBinding;

// A short-lived proof for this process and browser tab. It cannot stand in for
// a dashboard session, survive a password change or authorize unrelated APIs.
export function unlockRecovery(actor: Operator) {
  const now = Date.now();
  for (const [key, grant] of grants) if (grant.until <= now || grant.actor.sessionBinding === actor.sessionBinding) grants.delete(key);
  if (grants.size >= 256) grants.delete(grants.keys().next().value as string);
  const recoveryToken = randomBytes(32).toString('hex');
  grants.set(recoveryToken, { actor, until: now + lifetime });
  return { recoveryToken, lifetime };
}

export function requireRecovery(actor: Operator, token: unknown, revoke = false) {
  if (typeof token !== 'string' || token.length !== 64) throw new UnauthorizedException('Unlock Sentinel again.');
  const grant = grants.get(token);
  if (!grant || grant.until <= Date.now() || !sameOperator(grant.actor, actor)) throw new UnauthorizedException('Unlock Sentinel again.');
  if (revoke) grants.delete(token);
}
