import { appContext, userContext, type AppContextDto } from '@/api-client';
import { currentAuthenticatedSessionId } from '@/components/startup/auth-session-navigation';

type Account = AppContextDto['user'];
let opened: Account | null = null;

export const sameAccount = (a: Account, b: Account) => a.id === b.id && a.username === b.username && a.operator === b.operator;

/** The account a mounted workspace was filled for, whatever later answers say. */
export function openWorkspace(account: Account) {
  opened = account;
  return () => {
    if (opened === account) opened = null;
  };
}

/** Whether what is mounted still belongs to whoever is signed in now. Throws while that is unknown. */
export async function workspaceStillOwned(cancelled: AbortSignal) {
  const signal = AbortSignal.any([cancelled, AbortSignal.timeout(5000)]);
  const session = await userContext({ signal, throwOnError: true });
  if (!session.data) throw new Error('The session could not be checked.');
  if (!session.data.isLoggedIn) return !opened && !currentAuthenticatedSessionId();
  if (!opened) return true;
  const { data } = await appContext({ headers: { 'X-Orbis-Context': 'desktop' }, signal, throwOnError: true });
  return !opened || sameAccount(opened, data.user);
}
