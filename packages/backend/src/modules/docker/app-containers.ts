import { revisionOf } from '@/common/revision';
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

function previousInstallContainer(one: Dockerode.ContainerInfo, urn: AppUrn) {
  const labels = one.Labels;
  return (
    /^[a-f0-9]{64}$/.test(one.Id) &&
    labels?.['com.docker.compose.project'] === urn.replace(':', '_') &&
    labels['runtipi.appurn'] === urn &&
    labels['runtipi.managed'] === 'true' &&
    UUID_V4.test(labels['io.orbis.app-update.stage'] ?? '')
  );
}

export function removableInstallContainer(one: Dockerode.ContainerInfo, urn: AppUrn) {
  return previousInstallContainer(one, urn) && (one.State === 'created' || one.State === 'exited') && 'SizeRw' in one && one.SizeRw === 0;
}

export async function reviewPreviousInstall(docker: Dockerode, urn: AppUrn) {
  const containers = await docker.listContainers({ all: true, size: true, filters: appResourceFilters(urn), abortSignal: AbortSignal.timeout(1500) });
  const stopped = containers.filter((one) => removableInstallContainer(one, urn)).sort((a, b) => a.Id.localeCompare(b.Id));
  if (stopped.length !== containers.length) throw new Error('Existing containers need review. Check this app on the Apps page.');
  if (!stopped.length) return;
  const ids = stopped.map((one) => one.Id);
  const names = stopped.map((one) => one.Names[0]?.replace(/^\//, '') || one.Id.slice(0, 12));
  return { ids, names, revision: revisionOf({ ids, names }) };
}

export async function cleanPreviousInstall(docker: Dockerode, urn: AppUrn, verify: () => Promise<void>, reviewed?: string) {
  const force = reviewed === undefined;
  let ids: string[];
  if (force) {
    const containers = await appContainers(docker, urn, AbortSignal.timeout(1500)).catch(() => undefined);
    ids = containers?.own.filter((one) => previousInstallContainer(one, urn)).map((one) => one.Id) ?? [];
  } else {
    const previous = await reviewPreviousInstall(docker, urn);
    if (!previous) return;
    if (reviewed !== previous.revision) throw new Error('The leftover containers have changed. Review this install again.');
    ids = previous.ids;
  }
  for (const id of ids) {
    await verify();
    await docker
      .getContainer(id)
      .remove({ force, v: false })
      .catch((error: unknown) => {
        if (status(error) !== 404) throw error;
      });
  }
}
