import { isIP } from 'node:net';
import { sha256Hex, SHA256 } from '@/common/values';
import type Dockerode from 'dockerode';
import type { DockerApp } from '@runtipi/common/schemas';

const canonicalValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonicalValue(item)]),
    );
  }
  return value;
};
export const dockerAppHash = (value: unknown) => sha256Hex(JSON.stringify(canonicalValue(value)));
export const orderedDockerMounts = <Mount extends { Destination: string }>(mounts: readonly Mount[] = []) =>
  [...mounts].sort((a, b) => a.Destination.localeCompare(b.Destination));

const coreNames = new Set([
  'runtipi',
  'runtipi-db',
  'runtipi-queue',
  'runtipi-reverse-proxy',
  'orbis',
  'orbis-db',
  'orbis-queue',
  'orbis-reverse-proxy',
]);
const controllerImage = /^(?:ghcr\.io\/(?:runtipi\/runtipi|twentylines\/orbis))(?::|@)/;

export const protectedDockerContainer = (container: Dockerode.ContainerInfo) => {
  const labels = container.Labels ?? {};
  const service = labels['com.docker.compose.service'];
  const project = labels['com.docker.compose.project'];
  return (
    container.Names.some((name) => coreNames.has(name.replace(/^\//, '')) || /^\/?orbis-retained-/.test(name)) ||
    (['runtipi', 'orbis'].includes(project ?? '') && coreNames.has(service ?? '')) ||
    (controllerImage.test(container.Image) && (!service || coreNames.has(service))) ||
    ['controller', 'installer'].includes(labels['io.orbis.role'] ?? '') ||
    (SHA256.test(process.env.HOSTNAME ?? '') && container.Id === process.env.HOSTNAME)
  );
};

export const dockerAppGroup = (container: Dockerode.ContainerInfo) => {
  const labels = container.Labels ?? {};
  const project = labels['com.docker.compose.project'];
  if (project && labels['com.docker.compose.service']) {
    return ['compose', project, labels['com.docker.compose.project.working_dir'] ?? '', labels['com.docker.compose.project.config_files'] ?? ''];
  }
  return ['container', container.Id];
};

export const dockerContainerDefinition = (value: Dockerode.ContainerInspectInfo) =>
  dockerAppHash([value.Id, value.Name, value.Image, value.Config, value.HostConfig, orderedDockerMounts(value.Mounts)]);

export function dockerAppSummary(id: string, containers: Dockerode.ContainerInspectInfo[]): DockerApp {
  const first = containers[0];
  if (!first) throw new Error('Docker app has no containers');
  const labels = first.Config.Labels ?? {};
  const automatic = containers.some((item) => item.HostConfig.AutoRemove);
  const transitioning = containers.some((item) => !['running', 'exited', 'created', 'paused', 'restarting'].includes(item.State.Status));
  const independent = containers.every((item) => {
    const tags = item.Config.Labels ?? {};
    return (
      !/^\/?(?:orbis|runtipi)(?:-|$)/.test(item.Name) &&
      !['orbis', 'runtipi'].includes(tags['com.docker.compose.project'] ?? '') &&
      !controllerImage.test(item.Config.Image) &&
      !tags['runtipi.appurn'] &&
      tags['runtipi.managed']?.toLowerCase() !== 'true' &&
      !tags['io.orbis.role'] &&
      !tags['com.docker.swarm.service.id'] &&
      tags['com.docker.compose.oneoff']?.toLowerCase() !== 'true'
    );
  });
  return {
    // A recreated Compose project retains its group ID but must receive fresh consent.
    powerKey: independent && !automatic && !transitioning ? dockerAppHash([id, containers.map((item) => [item.Id, item.Name])]) : undefined,
    id,
    name: labels['com.docker.compose.project'] || first.Name.replace(/^\//, ''),
    source: containers.some((item) => item.Config.Labels?.['runtipi.managed']?.toLowerCase() === 'true') ? 'runtipi' : 'docker',
    containers: containers.map((item) => ({
      id: item.Id,
      name: item.Name.replace(/^\//, ''),
      image: item.Config.Image,
      state: item.State.Status,
      service: item.Config.Labels?.['com.docker.compose.service'] || null,
    })),
    running: containers.filter((item) => item.State.Running).length,
    removable: !automatic && !transitioning,
    unavailableReason: automatic
      ? 'Docker automatically removes one of these containers. Back up its storage before removing it outside Orbis.'
      : transitioning
        ? 'Wait for Docker to finish changing these containers, then refresh.'
        : null,
  };
}

export function dockerWebUrls(containers: Dockerode.ContainerInspectInfo[], address: string) {
  const family = isIP(address);
  if (!family || address.includes('%') || address.startsWith('127.') || ['::1', '::', '0.0.0.0'].includes(address)) return [];
  const host = family === 6 ? `[${address}]` : address;
  const candidates = new Set<string>();
  for (const container of containers) {
    if (container.State.Status !== 'running' || container.HostConfig.NetworkMode === 'host') continue;
    const health = container.Config.Healthcheck?.Test?.join(' ') ?? '';
    const hints = new Map<string, string>();
    for (const match of health.matchAll(/\b(https?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(?=[/\s"']|$)/gi)) {
      hints.set(`${match[2]}/tcp`, match[1]?.toLowerCase() ?? 'http');
    }
    for (const [key, value] of Object.entries(container.Config.Labels ?? {})) {
      if (!/^traefik\.http\.services\.[\w-]+\.loadbalancer\.server\.port$/.test(key) || !/^\d{1,5}$/.test(value)) continue;
      const scheme = container.Config.Labels[key.replace(/port$/, 'scheme')];
      if (scheme === 'https' || scheme === 'http' || !scheme) hints.set(`${value}/tcp`, scheme || (value === '443' ? 'https' : 'http'));
    }
    for (const [mapping, ports] of Object.entries(container.NetworkSettings?.Ports ?? {})) {
      if (!hints.has(mapping) && !/^(80|443|3000|5000|8000|8080|8081|8096|8123|8443|9000|9090|9443)\/tcp$/.test(mapping)) continue;
      const scheme = hints.get(mapping) ?? (['443/tcp', '8443/tcp', '9443/tcp'].includes(mapping) ? 'https' : 'http');
      for (const binding of ports ?? []) {
        if (![address, family === 6 ? '::' : '0.0.0.0'].includes(binding.HostIp)) continue;
        const port = Number(binding.HostPort);
        if (Number.isInteger(port) && port > 0 && port <= 65535) candidates.add(new URL(`${scheme}://${host}:${port}/`).href);
      }
    }
  }
  return [...candidates].sort();
}
