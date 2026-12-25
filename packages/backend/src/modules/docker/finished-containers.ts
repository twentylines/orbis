import { setTimeout as wait } from 'node:timers/promises';
import Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import { isRecord } from '@/common/values';
import { appContainers } from './app-containers';

type Labels = Record<string, string> | undefined;
const COMPLETED = 'service_completed_successfully';
const key = (labels: Labels, service = labels?.['com.docker.compose.service']) => `${labels?.['com.docker.compose.project']}/${service}`;

/** The helpers that other containers of the same app wait for until they are done. */
export function awaitedHelpers(containers: Labels[]) {
  const awaited = new Set<string>();
  for (const labels of containers)
    for (const entry of (labels?.['com.docker.compose.depends_on'] ?? '').split(',')) {
      const [service, condition] = entry.split(':');
      if (condition === COMPLETED) awaited.add(key(labels, service));
    }
  return awaited;
}

/**
 * A helper that ended well did its work, and Docker does not start it again.
 * `on-failure` alone does not prove this. Docker also leaves such a container stopped after it was restarted itself.
 */
export function hasFinished(
  container: Pick<Dockerode.ContainerInspectInfo, 'State' | 'Config'> & Partial<Dockerode.ContainerInspectInfo>,
  awaited: ReadonlySet<string>,
) {
  const { State, Config, HostConfig } = container;
  if (!HostConfig || State.Status !== 'exited' || State.ExitCode !== 0 || State.Running || State.Restarting || State.Dead || State.OOMKilled)
    return false;
  const policy = HostConfig.RestartPolicy?.Name || 'no';
  if (awaited.has(key(Config.Labels))) return ['no', 'on-failure'].includes(policy);
  return policy === 'no' && Config.Labels?.['traefik.enable'] !== 'true' && !Object.keys(HostConfig.PortBindings ?? {}).length;
}

export function hasHelpers(compose: unknown) {
  const services = isRecord(compose) && isRecord(compose.services) ? Object.values(compose.services).filter(isRecord) : [];
  return services.some(
    ({ restart, depends_on: needs }) =>
      !restart || restart === 'no' || (isRecord(needs) && Object.values(needs).some((item) => isRecord(item) && item.condition === COMPLETED)),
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
