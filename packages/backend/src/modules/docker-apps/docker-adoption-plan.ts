import path from 'node:path';
import type Dockerode from 'dockerode';
import { dockerAppHash, dockerContainerDefinition, dockerId } from './docker-apps.model';

type Container = Dockerode.ContainerInspectInfo;
type PortBindings = Record<string, { HostIp?: string; HostPort?: string }[] | null>;

export class DockerAdoptionError extends Error {}
export const adoptionError = (message: string) => new DockerAdoptionError(message);

export function hasUnmappedLayerChanges(changes: unknown, mountDestinations: ReadonlySet<string>) {
  // Dockerode can return the raw response buffer when Docker reports JSON null.
  if (changes === null || (Buffer.isBuffer(changes) && changes.length <= 16 && changes.toString('utf8').trim() === 'null')) return false;
  // Docker can add the exact mountpoint to the image’s writable layer when the path is missing.
  return (
    !Array.isArray(changes) ||
    changes.some((change) => change?.Kind !== 1 || typeof change.Path !== 'string' || !mountDestinations.has(change.Path))
  );
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: Reject control characters from the Docker path.
const safePathCharacters = /^[^\x00-\x1f\x7f\\:]+$/;
const validPath = (value: string) =>
  value.startsWith('/') && value !== '/' && path.posix.normalize(value) === value && safePathCharacters.test(value) && value.length <= 1024;
export const pathContains = (parent: string, child: string) =>
  parent !== '' && (parent === child || child.startsWith(parent === '/' ? '/' : `${parent}/`));
const overlaps = (first: string, second: string) => pathContains(first, second) || pathContains(second, first);
const hash = /^sha256:[a-f0-9]{64}$/;
const serviceLabel = 'com.docker.compose.service';
const projectLabel = 'com.docker.compose.project';
const sorted = (value: string[] | null | undefined) => [...(value ?? [])].sort();

export type AdoptionFileMapping = {
  service: string;
  sourceId: string;
  sourceType: 'bind' | 'volume';
  sourceName: string;
  sourcePath: string;
  containerPath: string;
  targetId: string;
  targetPath: string;
  relativePath: string;
};
export type AdoptionTargetBinding = {
  urn: string;
  version: number;
  displayVersion: string;
  installId: string;
  appId: number;
  createdAt: number;
  packageSha256: string;
};
export type AdoptionPlan = {
  reviewId: string;
  sourceId: string;
  target: AdoptionTargetBinding;
  services: { source: string; target: string; image: string; imageId: string; restartPolicy: string }[];
  storage: AdoptionFileMapping[];
};

const assertIdentity = (value: Container) => {
  if (!dockerId.test(value.Id) || !hash.test(value.Image)) throw adoptionError('The container image identity could not be verified.');
};

const hostname = (value: Container) => (value.Config.Hostname === value.Id.slice(0, 12) ? '' : value.Config.Hostname || '');

const config = (value: Container) => {
  const { Config: settings } = value;
  const host = value.HostConfig as Container['HostConfig'] & {
    CgroupnsMode?: string;
  };
  const ports: PortBindings = host.PortBindings ?? {};
  const environment = sorted(settings.Env);
  if (new Set(environment.map((entry) => entry.split('=', 1)[0])).size !== environment.length)
    throw adoptionError('A container has duplicate environment settings. Review its configuration before adopting it.');
  return {
    environment,
    user: settings.User || '',
    workingDirectory: settings.WorkingDir || '',
    hostname: hostname(value),
    entrypoint: settings.Entrypoint ?? [],
    command: settings.Cmd ?? [],
    health: settings.Healthcheck ?? null,
    domain: settings.Domainname || '',
    tty: settings.Tty === true,
    openStdin: settings.OpenStdin === true,
    exposedPorts: Object.keys(settings.ExposedPorts ?? {}).sort(),
    stdinOnce: settings.StdinOnce === true,
    stopSignal: (settings as Container['Config'] & { StopSignal?: string }).StopSignal || '',
    privileged: host.Privileged === true,
    readOnlyRoot: host.ReadonlyRootfs === true,
    capabilitiesAdded: sorted(host.CapAdd),
    capabilitiesDropped: sorted(host.CapDrop),
    security: sorted(host.SecurityOpt),
    userNamespace: host.UsernsMode || '',
    pidNamespace: host.PidMode || '',
    ipc: host.IpcMode || '',
    uts: host.UTSMode || '',
    runtime: host.Runtime || '',
    cgroup: host.Cgroup || '',
    storageOptions: host.StorageOpt ?? {},
    maskedPaths: sorted(host.MaskedPaths),
    readonlyPaths: sorted(host.ReadonlyPaths),
    cgroupParent: host.CgroupParent || '',
    cgroupNamespace: host.CgroupnsMode || '',
    devices: host.Devices ?? [],
    deviceRequests: host.DeviceRequests ?? [],
    deviceRules: (host as typeof host & { DeviceCgroupRules?: string[] }).DeviceCgroupRules ?? [],
    groups: sorted(host.GroupAdd),
    ulimits: [...(host.Ulimits ?? [])].sort((a, b) => (a.Name ?? '').localeCompare(b.Name ?? '')),
    sysctls: host.Sysctls ?? {},
    tmpfs: host.Tmpfs ?? {},
    sharedMemory: host.ShmSize,
    memory: host.Memory || 0,
    memorySwap: host.MemorySwap || 0,
    memoryReservation: host.MemoryReservation || 0,
    oomKillDisable: host.OomKillDisable === true,
    memorySwappiness: host.MemorySwappiness ?? null,
    oomScore: host.OomScoreAdj || 0,
    cpuShares: host.CpuShares || 0,
    nanoCpus: host.NanoCpus || 0,
    cpuPeriod: host.CpuPeriod || 0,
    cpuRealtimePeriod: host.CpuRealtimePeriod || 0,
    cpuRealtimeRuntime: host.CpuRealtimeRuntime || 0,
    cpuQuota: host.CpuQuota || 0,
    cpuSet: host.CpusetCpus || '',
    memorySet: host.CpusetMems || '',
    pidLimit: host.PidsLimit ?? 0,
    blockIoWeight: host.BlkioWeight || 0,
    blockIoWeightDevice: host.BlkioWeightDevice ?? [],
    blockIoRead: host.BlkioDeviceReadBps ?? [],
    blockIoWrite: host.BlkioDeviceWriteBps ?? [],
    blockIoReadIops: host.BlkioDeviceReadIOps ?? [],
    blockIoWriteIops: host.BlkioDeviceWriteIOps ?? [],
    init: host.Init === true,
    logging: host.LogConfig ?? null,
    ports: Object.fromEntries(
      Object.entries(ports).map(([key, bindings]) => [key, (bindings ?? []).map((value) => [value.HostIp || '', value.HostPort]).sort()]),
    ),
  };
};

const networkAliases = (container: Container) =>
  new Set(Object.values(container.NetworkSettings.Networks ?? {}).flatMap((network) => network.Aliases ?? []));

export function createDockerAdoptionPlan(input: {
  daemon: string;
  sourceId: string;
  sources: Container[];
  targets: Container[];
  target: AdoptionTargetBinding;
  targetHostPath: string;
  sourceNetworkIds: string[];
  targetNetworkIds: string[];
}): AdoptionPlan {
  const { sources, targets, target, sourceId, targetHostPath } = input;
  if (
    !input.daemon ||
    !dockerId.test(sourceId) ||
    !validPath(targetHostPath) ||
    sources.length < 1 ||
    sources.length > 8 ||
    sources.length !== targets.length
  )
    throw adoptionError('Choose an exact catalogue deployment with one matching container per service.');
  const projects = new Set(sources.map((item) => item.Config.Labels?.[projectLabel]).filter(Boolean));
  if (sources.length > 1 && (projects.size !== 1 || sources.some((item) => !item.Config.Labels?.[projectLabel])))
    throw adoptionError('A multi-service source must be a complete Compose project.');
  const project = target.urn.replace(':', '_');
  const storage: AdoptionFileMapping[] = [];
  const services: AdoptionPlan['services'] = [];
  const matched = new Set<string>();
  for (const source of sources) {
    assertIdentity(source);
    const service = source.Config.Labels?.[serviceLabel];
    const available = targets.filter(
      (candidate) =>
        sources.length === 1 || candidate.Config.Labels?.[serviceLabel] === service || (!!service && networkAliases(candidate).has(service)),
    );
    const prepared = available[0];
    if (!prepared || available.length !== 1 || matched.has(prepared.Id))
      throw adoptionError('The Compose service names or private aliases do not map uniquely to the catalogue deployment.');
    assertIdentity(prepared);
    matched.add(prepared.Id);
    if (
      prepared.Config.Labels?.['runtipi.appurn'] !== target.urn ||
      prepared.Config.Labels?.['runtipi.managed'] !== 'true' ||
      prepared.Config.Labels?.[projectLabel] !== project
    )
      throw adoptionError('The selected containers do not belong to the prepared catalogue app.');
    if (source.Image !== prepared.Image) throw adoptionError('The original and catalogue containers have different image digests.');
    if (
      source.State.Status !== 'exited' ||
      source.State.ExitCode !== 0 ||
      source.State.Running ||
      !['', 'no'].includes(source.HostConfig.RestartPolicy?.Name ?? '')
    )
      throw adoptionError('Stop the original app cleanly and disable its Docker restart policy before requesting adoption.');
    if (prepared.State.Status !== 'created' || prepared.State.Running || !/^0001-01-01T00:00:00(?:\.0+)?Z$/.test(prepared.State.StartedAt))
      throw adoptionError('Use a catalogue installation prepared with its containers stopped and never started.');
    if (
      [source, prepared].some((item) => {
        const { HostConfig: host } = item;
        return (
          host.AutoRemove ||
          host.PublishAllPorts ||
          (host.PidMode && host.PidMode !== 'private') ||
          (host.IpcMode && !['private', 'shareable'].includes(host.IpcMode)) ||
          (host.UTSMode && host.UTSMode !== 'private') ||
          host.VolumesFrom?.length ||
          host.Links?.length ||
          Object.values(item.NetworkSettings.Networks ?? {}).some((network) => {
            const address = (network as typeof network & { IPAMConfig?: Record<string, unknown> }).IPAMConfig;
            return (
              address && Object.entries(address).some(([key, value]) => (key !== 'IPv4Address' && key !== 'IPv6Address') || value !== '')
            );
          }) ||
          host.ExtraHosts?.length ||
          host.Dns?.length ||
          host.DnsOptions?.length ||
          host.DnsSearch?.length ||
          host.Privileged ||
          (host.UsernsMode && host.UsernsMode !== 'default') ||
          /^(?:host|none|container:)/.test(host.NetworkMode ?? '') ||
          Object.keys(item.Config.Labels ?? {}).some(
            (key) => (key.startsWith('traefik.') && key !== 'traefik.enable') || (key === 'traefik.enable' && item.Config.Labels[key] !== 'false'),
          )
        );
      })
    )
      throw adoptionError('The deployment uses proxy routing, special networking, or privileges that require a separate migration.');
    if (dockerAppHash(config(source)) !== dockerAppHash(config(prepared)))
      throw adoptionError('Runtime settings differ. Match the environment, published ports, health check and resource limits before adoption.');
    const aliases = networkAliases(prepared);
    const sourceName = source.Name.replace(/^\//, '');
    for (const alias of networkAliases(source)) {
      if (alias !== sourceName && alias !== source.Id && alias !== source.Id.slice(0, 12) && !aliases.has(alias))
        throw adoptionError('A name used on the original Docker network is missing from the catalogue deployment.');
    }
    if (!source.Mounts.length || source.Mounts.length !== prepared.Mounts.length)
      throw adoptionError('Each service needs a complete one-to-one mapping of its persistent directories.');
    for (const mount of source.Mounts) {
      const destinations = prepared.Mounts.filter((value) => value.Destination === mount.Destination);
      const destination = destinations[0];
      if (
        !destination ||
        destinations.length !== 1 ||
        !['bind', 'volume'].includes(mount.Type) ||
        !validPath(mount.Source) ||
        !validPath(mount.Destination) ||
        !validPath(destination.Source) ||
        !mount.RW ||
        !destination.RW ||
        (mount.Propagation && mount.Propagation !== 'rprivate') ||
        (destination.Propagation && destination.Propagation !== 'rprivate') ||
        destination.Type !== 'bind' ||
        destination.Source === targetHostPath ||
        !pathContains(targetHostPath, destination.Source) ||
        overlaps(targetHostPath, mount.Source)
      )
        throw adoptionError('Use local writable bind or Docker volumes with distinct writable catalogue data directories.');
      const relativePath = path.posix.relative(targetHostPath, destination.Source);
      const parts = relativePath.split('/');
      if (parts.length > 8 || parts.some((part) => !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(part) || part === 'app.env'))
        throw adoptionError('The catalogue data directory must be a dedicated child path of the app storage root.');
      if (
        storage.some(
          (existing) =>
            overlaps(existing.sourcePath, mount.Source) ||
            overlaps(existing.targetPath, destination.Source) ||
            (existing.sourceId === source.Id && overlaps(existing.containerPath, mount.Destination)),
        )
      )
        throw adoptionError('Overlapping or shared directories need a separate migration.');
      storage.push({
        service: prepared.Config.Labels[serviceLabel] ?? '',
        sourceId: source.Id,
        sourceType: mount.Type as 'bind' | 'volume',
        sourceName: mount.Name ?? mount.Source,
        sourcePath: mount.Source,
        containerPath: mount.Destination,
        targetId: prepared.Id,
        targetPath: destination.Source,
        relativePath,
      });
    }
    services.push({
      source: sourceName,
      target: prepared.Name.replace(/^\//, ''),
      image: prepared.Config.Image,
      imageId: prepared.Image,
      restartPolicy: prepared.HostConfig.RestartPolicy?.Name || 'no',
    });
  }
  storage.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  services.sort((a, b) => a.target.localeCompare(b.target));
  if (storage.length > 16) throw adoptionError('The deployment exceeds the supported number of independently copied data directories.');
  const definitions = (containers: Container[]) =>
    containers
      .map((value) => [
        value.Id,
        dockerContainerDefinition(value),
        value.State.StartedAt,
        value.State.FinishedAt,
        Object.fromEntries(
          Object.entries(value.NetworkSettings.Networks ?? {}).map(([name, network]) => [
            name,
            { id: network.NetworkID, aliases: sorted(network.Aliases) },
          ]),
        ),
      ])
      .sort();
  const reviewId = dockerAppHash({
    daemon: input.daemon,
    sourceId,
    target,
    storage,
    services,
    sourceNetworkIds: [...input.sourceNetworkIds].sort(),
    targetNetworkIds: [...input.targetNetworkIds].sort(),
    sources: definitions(sources),
    targets: definitions(targets),
  });
  return { reviewId, sourceId, target, services, storage };
}
