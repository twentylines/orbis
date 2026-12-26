import { UUID_V4 } from '@/common/values';
import { setTimeout as delay } from 'node:timers/promises';
import type Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';

const status = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode;

export const appResourceFilters = (appUrn: AppUrn) => ({ label: [`com.docker.compose.project=${appUrn.replace(':', '_')}`] });

/** A Compose project of the user can have the same name as an app, so containers have to prove whose they are.
 * Services that the user added to an app carry no label of Orbis, but they share the folder of the app. */
export async function appContainers(docker: Dockerode, appUrn: AppUrn, abortSignal?: AbortSignal) {
  const all = await docker.listContainers({ all: true, filters: appResourceFilters(appUrn), ...(abortSignal && { abortSignal }) });
  if (!Array.isArray(all)) throw new Error('App containers could not be read.');
  const [name, store] = appUrn.split(':');
  const folder = ({ Labels }: Dockerode.ContainerInfo) => Labels?.['com.docker.compose.project.working_dir'] ?? '';
  const labelled = ({ Labels }: Dockerode.ContainerInfo) =>
    Labels?.['runtipi.appurn'] ? Labels['runtipi.appurn'] === appUrn : Labels?.['runtipi.managed'] === 'true';
  const folders = new Set(all.filter(labelled).map(folder).filter(Boolean));
  const own = all.filter(
    (one) => labelled(one) || (!one.Labels?.['runtipi.appurn'] && (folders.has(folder(one)) || folder(one).endsWith(`/apps/${store}/${name}`))),
  );
  return { own, shared: own.length < all.length };
}

/** Without Compose, for an app whose files cannot tell which containers it has. */
export async function stopAppContainers(docker: Dockerode, appUrn: AppUrn) {
  for (const { Id, State } of (await appContainers(docker, appUrn)).own) {
    const container = docker.getContainer(Id);
    if (State === 'paused') await container.unpause().catch(() => undefined);
    await container.stop({ t: 30 }).catch((error: unknown) => {
      if (status(error) !== 304 && status(error) !== 404) throw error;
    });
  }
  // Docker can acknowledge stop before its container list reflects the exit.
  for (let attempt = 0; attempt <= 20; attempt++) {
    if (attempt) await delay(50);
    const { own } = await appContainers(docker, appUrn);
    if (!own.some(({ State }) => ['running', 'paused', 'restarting'].includes(State))) return;
  }
  throw new Error('Docker did not stop all containers of this app. Try again.');
}

/** Their volumes stay. */
export async function removeAppContainers(docker: Dockerode, appUrn: AppUrn) {
  for (const { Id } of (await appContainers(docker, appUrn)).own)
    await docker
      .getContainer(Id)
      .remove({ force: true })
      .catch((error: unknown) => {
        if (status(error) !== 404) throw error;
      });
  if ((await appContainers(docker, appUrn)).own.length) throw new Error('Docker did not remove all containers of this app. Try again.');
}

export async function cleanPreviousInstall(docker: Dockerode, urn: AppUrn, verify: () => Promise<void>) {
  const containers = await appContainers(docker, urn, AbortSignal.timeout(650)).catch(() => undefined);
  for (const { Id, Labels } of containers?.own ?? []) {
    if (
      Labels['com.docker.compose.project'] !== urn.replace(':', '_') ||
      Labels['runtipi.appurn'] !== urn ||
      Labels['runtipi.managed'] !== 'true' ||
      !UUID_V4.test(Labels['io.orbis.app-update.stage'] ?? '')
    )
      continue;
    await verify();
    await docker
      .getContainer(Id)
      .remove({ force: true })
      .catch((error: unknown) => {
        if (status(error) !== 404) throw error;
      });
  }
}
