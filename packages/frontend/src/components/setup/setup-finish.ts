import type { QueryClient } from '@tanstack/react-query';
import { acknowledgeWelcome } from '@/api-client';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { clusterRequest } from '@/desktop/cluster';
import { type FirstApp, installFirstApps } from './first-apps';
import type { Picture } from './setup-looks';
import { type SetupLook, setupDraft, setupSession, setupWorkspace } from './setup-session';

export type SetupChoices = { name: string; look: SetupLook; picture: Picture; apps: FirstApp[] };

/** Name and picture as the other servers see them. A server that was just paired belongs to the other one, which decides that. */
async function introduce(name: string, picture: Picture) {
  const { localId, role } = await clusterRequest<{ localId: string; role: string }>('');
  if (role !== 'standalone') return;
  await clusterRequest('/server-name', 'PUT', { name });
  await clusterRequest(`/servers/${encodeURIComponent(localId)}/look`, 'PUT', { look: { kind: 'device', ...picture } });
}

/** Saves the setup and names the apps that could not be installed. `queued` survives a second try. */
export async function finishSetup({ name, look, picture, apps }: SetupChoices, queued: Set<string>, client: QueryClient) {
  const { origin, operator } = await setupWorkspace(AbortSignal.timeout(30_000));
  await acknowledgeWelcome({ signal: AbortSignal.timeout(20_000), throwOnError: true });
  let refused: string[] = [];
  if (operator) await introduce(name, picture).catch(() => undefined);
  if (operator && origin === 'fresh') refused = await installFirstApps(apps, queued);
  const workspace = setupSession().workspace;
  if (!workspace) throw new Error('Your workspace did not load.');
  await workspace.complete(name, setupDraft(workspace.preferences, look), async () => {
    await Promise.all([
      import('@/modules/dashboard/pages/dashboard'),
      client.fetchQuery({ ...getInstalledAppsOptions(), staleTime: 0, retry: false }),
      document.fonts?.ready,
    ]);
    return false;
  });
  return refused;
}
