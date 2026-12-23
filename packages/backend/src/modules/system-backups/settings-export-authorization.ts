import type { Request } from 'express';
import type { AuthService } from '../auth/auth.service';

const lifetime = 60 * 60_000;
const fail = () => new Error('Settings export authorization is not active.');

/** Confirms the operator once. The result checks that the same session is still allowed to continue. */
export async function authorizeSettingsExport(
  auth: AuthService,
  request: Request,
  credentials: { password: string; totpCode?: string },
  ownerId: number,
) {
  const actor = await auth.operatorActionContext(request);
  if (actor.userId !== ownerId) throw fail();
  const expires = Date.now() + lifetime;
  const recheck = async () => {
    const current = await auth.operatorActionContext(request);
    if (
      Date.now() >= expires ||
      current.userId !== actor.userId ||
      current.sessionBinding !== actor.sessionBinding ||
      current.securityBinding !== actor.securityBinding
    )
      throw fail();
  };
  await auth.verifySensitiveAction(ownerId, credentials.password, credentials.totpCode);
  await recheck();
  return recheck;
}
