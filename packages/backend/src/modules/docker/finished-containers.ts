import { setTimeout as wait } from 'node:timers/promises';
import Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import { isRecord, sha256Hex } from '@/common/values';
import { appContainers } from './app-containers';

type Labels = Record<string, string> | undefined;
const COMPLETED = 'service_completed_successfully';
const key = (labels: Labels, service = labels?.['com.docker.compose.service']) => `${labels?.['com.docker.compose.project']}/${service}`;

/** The helpers that other containers of the same app wait for until they are done. */
export function awaitedHelpers(containers: Labels[], awaited = new Set<string>()) {
  for (const labels of containers) {
    const dependencies = labels?.['com.docker.compose.depends_on'];
    if (!labels || !dependencies?.includes(COMPLETED)) continue;
    let prefix = '';
    if (labels['io.orbis.umbrel'] !== 'true') {
      const urn = labels['runtipi.appurn'];
      if (
        labels['io.orbis.umbrel'] !== undefined ||
        labels['runtipi.managed'] !== 'true' ||
        !urn ||
        labels['com.docker.compose.project'] !== urn.replace(':', '_')
      )
        continue;
      prefix = `umbrel_${sha256Hex(urn).slice(0, 20)}_`;
      if (!labels['com.docker.compose.service']?.startsWith(prefix)) continue;
    }
    for (const entry of dependencies.split(',')) {
      const [service, condition] = entry.split(':');
      if (condition === COMPLETED && service?.startsWith(prefix)) awaited.add(key(labels, service));
    }
  }
  return awaited;
}

type Inspection = Pick<Dockerode.ContainerInspectInfo, 'State' | 'Config'> & Partial<Dockerode.ContainerInspectInfo>;

export function completedService({ State, Config, HostConfig }: Inspection) {
  if (!HostConfig || State.Status !== 'exited' || State.ExitCode !== 0 || State.Running || State.Restarting || State.Dead || State.OOMKilled) return;
  if (['no', 'on-failure'].includes(HostConfig.RestartPolicy?.Name || 'no')) return key(Config.Labels);
}

/** A helper that others wait for ended well, and Docker does not start it again. Any other container that ended is missing. */
export function hasFinished(container: Inspection, awaited: ReadonlySet<string>) {
  const service = completedService(container);
  return service !== undefined && awaited.has(service);
}

export function hasHelpers(compose: unknown) {
  if (!isRecord(compose) || !compose['x-orbis-umbrel']) return false;
  const services = isRecord(compose.services) ? Object.values(compose.services).filter(isRecord) : [];
  return services.some(
    ({ depends_on: needs }) => isRecord(needs) && Object.values(needs).some((item) => isRecord(item) && item.condition === COMPLETED),
  );
}

/** Compose stops waiting for an app as soon as one container ends, also when that one did its work. This waits for the others. */
export async function helpersSettled(
  appUrn: AppUrn,
  { active, composeFailed }: { active?: unknown; composeFailed: boolean },
  docker: Pick<Dockerode, 'listContainers' | 'getContainer'> = new Dockerode(),
  limit = 120_000,
) {
  const end = Date.now() + limit;
  for (;;) {
    const abortSignal = AbortSignal.timeout(30_000);
    const { own } = await appContainers(docker as Dockerode, appUrn, abortSignal);
    const all = await Promise.all(own.map(({ Id }) => docker.getContainer(Id).inspect({ abortSignal })));
    const awaited = awaitedHelpers(all.map(({ Config }) => Config.Labels));
    const finished = all.filter((item) => hasFinished(item, awaited));
    if (composeFailed && !finished.length) return false;
    const others = all.filter(
      (item) => !finished.includes(item) && (!Array.isArray(active) || active.includes(item.Config.Labels['com.docker.compose.service'])),
    );
    const running = others.filter(({ State }) => State.Running && !State.Paused);
    if (!running.length || running.length !== others.length || running.some(({ State }) => State.Health?.Status === 'unhealthy')) return false;
    if (!running.some(({ State }) => State.Restarting || State.Health?.Status === 'starting')) return true;
    if (Date.now() >= end) return false;
    await wait(1000);
  }
}
