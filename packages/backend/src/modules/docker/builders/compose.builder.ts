import { dnsLabel, listeners, own, type Network } from '../published-ports';
import { sha256Hex, isRecord } from '@/common/values';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { isIP } from 'node:net';
import type { AppEventFormInput } from '@/modules/queue/entities/app-events';
import { type AppInfo, type DynamicComposeSchemaYaml, type XRuntipiServiceParams } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import deepmerge from 'deepmerge';
import type Dockerode from 'dockerode';
import * as yaml from 'yaml';
import { keptFromContainers } from '../container-labels';
import { TraefikLabelsBuilder } from './traefik-labels.builder';

/**
 * Interpolate {{RUNTIPI_APP_ID}} placeholders in labels with the actual app ID
 */
const interpolateLabels = (labels: Record<string, string | number | boolean>, appId: string): Record<string, string | number | boolean> => {
  const interpolated: Record<string, string | number | boolean> = {};

  for (const [key, value] of Object.entries(labels)) {
    const interpolatedKey = key.replace(/\{\{\s*RUNTIPI_APP_ID\s*\}\}/g, appId);
    const interpolatedValue = typeof value === 'string' ? value.replace(/\{\{\s*RUNTIPI_APP_ID\s*\}\}/g, appId) : value;

    interpolated[interpolatedKey] = interpolatedValue;
  }

  return interpolated;
};

/**
 * Normalize labels to a record format
 */
const normalizeLabels = (labels: unknown): Record<string, string | number | boolean> => {
  if (!labels) return {};
  if (Array.isArray(labels)) {
    const normalized: Record<string, string | number | boolean> = {};
    for (const label of labels) {
      const [key, ...valueParts] = label.split('=');
      normalized[key] = valueParts.join('=');
    }
    return normalized;
  }

  return labels as Record<string, string | number | boolean>;
};

/**
 * Normalize networks to a record format
 */
const normalizeNetworks = (networks: unknown) => {
  if (!networks) return {};
  if (Array.isArray(networks)) {
    const normalized: { [key: string]: unknown } = {};

    for (const net of networks) {
      normalized[net] = {};
    }

    return normalized;
  }

  return networks as NormalizedComposeService['networks'];
};

const normalizePorts = (ports: unknown) => {
  if (!ports) return undefined;
  return Array.isArray(ports) ? ports.map((port: unknown) => (typeof port === 'object' && port !== null ? port : String(port))) : [];
};

const shortPort = /^(?:(.*):)?(\$\{[^{}]+\}|[^:/{}]+):(\$\{[^{}]+\}|[^:/{}]+)(?:\/([^/]+))?$/;
const appPort = /^(?:\$APP_PORT|\$\{APP_PORT(?::?[-?][^{}]*)?\})$/;

function isBindAddress(host: unknown) {
  if (host === undefined || host === '') return true;
  if (typeof host !== 'string') return false;
  return isIP(host.replace(/^\[(.*)\]$/, '$1')) !== 0 || /^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*(?::?[-+?][^{}]*)?\})$/.test(host);
}

function portRange(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = /^(\d+)(?:-(\d+))?$/.exec(String(value));
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2] ?? match[1]);
  return start > 0 && end >= start && end <= 65535 ? { start, end } : null;
}

function portBinding(port: unknown): Record<string, unknown> | null {
  if (isRecord(port)) return port as Record<string, unknown>;
  const match = typeof port === 'string' && shortPort.exec(port);
  return match ? { host_ip: match[1], published: match[2], target: match[3], protocol: match[4] } : null;
}

function mainTcpPorts(ports: unknown[], internalPort: string | number, selectedPort?: number) {
  const main = portRange(internalPort);
  return ports.filter((port) => {
    const binding = portBinding(port);
    if (!binding) return false;
    const { host_ip: host, published, target, protocol = 'tcp' } = binding;
    if (protocol !== 'tcp' || !isBindAddress(host)) return false;
    if (typeof published === 'string' && appPort.test(published)) return String(target) === String(internalPort);
    if (selectedPort === undefined || !Number.isInteger(selectedPort) || !main || main.start !== main.end) return false;

    const publishedPorts = portRange(published);
    const targetPorts = portRange(target);
    return (
      publishedPorts &&
      targetPorts &&
      publishedPorts.end - publishedPorts.start === targetPorts.end - targetPorts.start &&
      selectedPort >= publishedPorts.start &&
      selectedPort <= publishedPorts.end &&
      main.start === targetPorts.start + selectedPort - publishedPorts.start
    );
  });
}

function publishWebPort(ports: unknown[], internalPort: string | number, selectedPort?: number, lanAddress?: string) {
  const matches = mainTcpPorts(ports, internalPort, selectedPort);
  if (!matches.length) {
    const main = `\${APP_PORT}:${internalPort}`;
    if (lanAddress) ports.push(`127.0.0.1:${main}`, `${lanAddress}:${main}`);
    else ports.push(main);
    return;
  }
  // A single unqualified template mapping also inherits the bridge default.
  // Never widen explicit host addresses or whole port ranges.
  if (!lanAddress || matches.length !== 1) return;
  const [entry] = matches;
  const binding = portBinding(entry);
  if (!binding || binding.host_ip !== undefined || String(binding.target) !== String(internalPort)) return;
  if (!appPort.test(String(binding.published)) && String(binding.published) !== String(selectedPort)) return;
  const local = typeof entry === 'string' ? `127.0.0.1:${entry}` : { ...binding, host_ip: '127.0.0.1' };
  ports.splice(ports.indexOf(entry), 1, local, `${lanAddress}:${binding.published}:${internalPort}`);
}

type NormalizedComposeService = DynamicComposeSchemaYaml['services'][string] & {
  networks: { [key: string]: { gw_priority?: number } };
  ports: unknown[];
  labels: Record<string, string | number | boolean>;
};

type UmbrelRuntime = { requires_auth?: boolean; requires_https?: boolean; public_paths?: string[]; aliases?: Record<string, string[]> };

const appNetwork = () => process.env.RUNTIPI_DOCKER_NETWORK || 'runtipi_tipi_main_network';

/** Everything in these folders carries the label that containers may use. */
const ownFolder = /^\$(?:\{APP_DATA_DIR\}|APP_DATA_DIR\b)(?!.*\/\.\.(?:\/|$))/;

/** Files or devices of the server beyond the data of the app. What people move into the media folder keeps its label. */
function usesServerFiles(service: unknown, dataToo: boolean) {
  if (!isRecord(service)) return false;
  if (Array.isArray(service.devices) && service.devices.length) return true;
  if (!Array.isArray(service.volumes)) return false;
  return service.volumes.some((volume: unknown) => {
    const source = isRecord(volume) ? volume.type === 'bind' && volume.source : typeof volume === 'string' && volume.includes(':') && volume;
    return typeof source === 'string' && /^[/$~.]/.test(source) && (dataToo || !ownFolder.test(source));
  });
}

const chosenLabel = (options: unknown) => Array.isArray(options) && options.some((option) => /^label[=:]/.test(String(option)));

async function dockerUsesSELinux(docker: Dockerode) {
  try {
    const { SecurityOptions } = await docker.info();
    return Array.isArray(SecurityOptions) && SecurityOptions.some((option) => String(option).split(',').includes('name=selinux'));
  } catch {
    return false;
  }
}

function readServices(compose: string | null | undefined): Record<string, unknown> {
  try {
    const content: unknown = compose ? yaml.parse(compose) : undefined;
    return isRecord(content) && isRecord(content.services) ? content.services : {};
  } catch {
    return {};
  }
}

function publishesDns(source: DynamicComposeSchemaYaml) {
  const groups = [source.services, ...(source['x-runtipi'].overrides ?? []).map(({ services }) => services)];
  return groups.some((group) => Object.values(group).some((service) => service.ports?.some((port) => String(portBinding(port)?.published) === '53')));
}

export class DockerComposeBuilder {
  /** With SELinux, Docker keeps containers from files and devices of the server that carry other labels, even if the app names them. */
  private selinux?: { overrides: Record<string, unknown>; dataToo: boolean };

  private network?: Network;
  private explicitInterface = false;
  constructor(private readonly lanAddress?: string) {}

  // A loopback-default bridge otherwise turns "Open port" into a host-only
  // listener. Limit the extra binding to this Orbis installation's LAN IP.
  static async forApp(
    docker: Dockerode,
    form: AppEventFormInput,
    address: string,
    dataDir: string,
    userCompose?: string | null,
    network?: Network,
    userEnv?: string | null,
    source?: DynamicComposeSchemaYaml,
  ) {
    const builder = await DockerComposeBuilder.forAddress(docker, form, address);
    builder.explicitInterface = Boolean(
      form.NETWORK_INTERFACE || process.env.NETWORK_INTERFACE || /^\s*(?:export\s+)?NETWORK_INTERFACE\s*=/m.test(userEnv ?? ''),
    );
    builder.network = network ?? (process.env.ORBIS_HOST_SOCKET && (!source || publishesDns(source)) ? await listeners() : undefined);
    if (await dockerUsesSELinux(docker)) builder.selinux = { overrides: readServices(userCompose), dataToo: await keptFromContainers(dataDir) };
    return builder;
  }

  private static async forAddress(docker: Dockerode, form: AppEventFormInput, address: string) {
    if (form.openPort && !form.enableAuth && isIP(address) === 4 && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(address)) {
      const name = appNetwork();
      const network = await docker
        .getNetwork(name)
        .inspect()
        .catch(() => undefined);
      if (
        network?.Name === name &&
        network.Driver === 'bridge' &&
        network.Internal === false &&
        network.Labels?.['orbis.managed'] === 'true' &&
        network.Options?.['com.docker.network.bridge.host_binding_ipv4'] === '127.0.0.1'
      ) {
        return new DockerComposeBuilder(address);
      }
    }
    return new DockerComposeBuilder();
  }

  private buildService = (
    service: DynamicComposeSchemaYaml['services'][string],
    form: AppEventFormInput,
    appUrn: AppUrn,
    hasMultipleServices: boolean,
    privateAliases?: string[],
    publicPaths?: string[],
  ) => {
    const { appName, appStoreId } = extractAppUrn(appUrn);

    const serviceCopy = { ...service };
    serviceCopy.networks = normalizeNetworks(serviceCopy.networks);
    serviceCopy.ports = normalizePorts(serviceCopy.ports);
    serviceCopy.labels = normalizeLabels(serviceCopy.labels);

    const xruntipiParams = service['x-runtipi'] || ({} as XRuntipiServiceParams);

    if (service.network_mode) {
      serviceCopy.networks = {} as NormalizedComposeService['networks'];
      // A service that only the user put on the host network has its own idea of its port.
      if (service.network_mode === 'host') {
        const web = xruntipiParams.is_main && xruntipiParams.internal_port;
        const ports = [...(serviceCopy.ports ?? []), ...(web ? [String(web)] : [])];
        if (ports.length) serviceCopy['x-orbis-host-ports'] = ports;
      }
      serviceCopy.ports = [];
    } else {
      if (hasMultipleServices) {
        serviceCopy.networks[`${appName}_${appStoreId}_network`] = {
          gw_priority: 0,
          ...(privateAliases ? { aliases: privateAliases } : {}),
        };
      }

      if (xruntipiParams.is_main || xruntipiParams.add_to_main_network) {
        serviceCopy.networks.tipi_main_network = {
          gw_priority: 1,
        };
      }
    }

    if (xruntipiParams.is_main) {
      if (form.openPort && !service.network_mode && xruntipiParams.internal_port) {
        serviceCopy.ports ??= [];
        publishWebPort(serviceCopy.ports, xruntipiParams.internal_port, form.port, form.enableAuth ? undefined : this.lanAddress);
      }

      if (xruntipiParams.internal_port && service.network_mode === undefined && (form.exposed || form.exposedLocal)) {
        const traefikLabels = new TraefikLabelsBuilder({
          storeId: appStoreId,
          appId: appName,
          internalPort: xruntipiParams.internal_port,
          exposedLocal: form.exposedLocal,
          exposed: form.exposed,
          domain: form.domain,
          enableAuth: form.enableAuth,
          localSubdomain: form.localSubdomain,
          publicPaths,
        })
          .addExposedLabels()
          .addExposedLocalLabels();

        serviceCopy.labels = { ...serviceCopy.labels, ...traefikLabels.build() };
      }
    }

    serviceCopy.labels = { ...serviceCopy.labels, 'runtipi.managed': 'true', 'runtipi.appurn': appUrn };
    if (xruntipiParams.is_main && xruntipiParams.internal_port) serviceCopy.labels['orbis.web-port'] = String(xruntipiParams.internal_port);

    const live = this.network;
    if (
      serviceCopy.ports?.length &&
      live?.addresses.length &&
      live.listeners.some((l) => l.port === 53 && !own(appUrn, l) && !['', '0.0.0.0', '::'].includes(l.address))
    ) {
      serviceCopy.ports = serviceCopy.ports.flatMap((entry): unknown[] => {
        let binding = portBinding(entry);
        if (!binding || String(binding.published) !== '53') return [entry];
        if (binding.host_ip === '${NETWORK_INTERFACE:-0.0.0.0}' && !this.explicitInterface) binding = { ...binding, host_ip: '' };
        if (!['', '0.0.0.0', '::', '[::]'].includes(String(binding.host_ip ?? ''))) return [entry];
        const ips = live.addresses.filter((ip) => !binding.host_ip || isIP(ip) === (binding.host_ip === '0.0.0.0' ? 4 : 6));
        if (!ips.length) return [entry];
        (serviceCopy.labels as NormalizedComposeService['labels'])[dnsLabel] = live.addresses.join(',');
        return ips.map((ip) => ({ ...binding, published: '53', target: Number(binding.target) || binding.target, host_ip: ip }));
      });
    }
    if (privateAliases) serviceCopy.labels['io.orbis.umbrel'] = 'true';

    if (!service.restart) {
      serviceCopy.restart = 'unless-stopped';
    }

    return serviceCopy as NormalizedComposeService;
  };

  public getDockerCompose = (
    input: DynamicComposeSchemaYaml,
    form: AppEventFormInput,
    appUrn: AppUrn,
    subnet: string,
    architecture?: string,
    appInfo?: (Pick<AppInfo, 'port'> & Partial<Pick<AppInfo, 'form_fields'>>) | null,
  ) => {
    const umbrel = input['x-orbis-umbrel'] as UmbrelRuntime | undefined;
    if (umbrel?.requires_https && (form.openPort === true || (!form.exposedLocal && !form.exposed)))
      throw new Error('This Umbrel application requires a secure Orbis proxy with direct port access disabled.');
    if (umbrel?.requires_auth && (form.enableAuth !== true || form.openPort === true || (!form.exposedLocal && !form.exposed))) {
      throw new Error('This Umbrel application requires an authenticated Orbis proxy with direct port access disabled.');
    }
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const appId = `${appName}-${appStoreId}`;

    const inputCopy = JSON.parse(JSON.stringify(input)) as DynamicComposeSchemaYaml;

    const privateAliases = new Map<string, string[]>();
    if (umbrel) {
      // Original Umbrel hostnames exist only on this app's isolated network. Shared
      // network DNS uses unique service keys, so separate imported apps cannot collide.
      const prefix = `umbrel_${sha256Hex(appUrn).slice(0, 20)}_`;
      const rename = (name: string) => `${prefix}${name}`;
      inputCopy.services = Object.fromEntries(
        Object.entries(inputCopy.services).map(([name, service]) => {
          privateAliases.set(rename(name), [...new Set([name, `${appName}_${name}_1`, ...(umbrel.aliases?.[name] ?? [])])]);
          if (Array.isArray(service.depends_on)) service.depends_on = service.depends_on.map((dependency) => rename(String(dependency)));
          else if (service.depends_on && typeof service.depends_on === 'object')
            service.depends_on = Object.fromEntries(
              Object.entries(service.depends_on).map(([dependency, settings]) => [rename(dependency), settings]),
            );
          return [rename(name), service];
        }),
      );
    }

    // Merge architecture-specific overrides
    if (architecture && inputCopy['x-runtipi']?.overrides) {
      const architectureOverrides = inputCopy['x-runtipi'].overrides.find((o) => o.architecture === architecture);
      if (architectureOverrides) {
        for (const [serviceName, overrideService] of Object.entries(architectureOverrides.services)) {
          if (inputCopy.services[serviceName]) {
            const arrayMode = {
              arrayMerge: (_target: unknown[], source: unknown[]) => source,
            };
            inputCopy.services[serviceName] = deepmerge(inputCopy.services[serviceName], overrideService, arrayMode);
          } else {
            inputCopy.services[serviceName] = overrideService;
          }
        }
      }
    }

    const services = Object.values(inputCopy.services).filter(Boolean);
    const entrypoint = services[0]?.entrypoint;
    const bindsFirstAddress =
      Array.isArray(entrypoint) && entrypoint.some((part) => typeof part === 'string' && part.includes('--webaddr $(hostname -I|cut -d\\  -f1 )'));
    const hasMultipleServices = services.length > 1 || (Boolean(umbrel) && !bindsFirstAddress);
    // A package field can supply a different APP_PORT during environment generation.
    const defaultAppPort = appInfo?.form_fields?.some((field) => field.env_variable === 'APP_PORT') ? undefined : appInfo?.port;
    const publicationForm = { ...form, port: form.port ?? defaultAppPort };

    for (const serviceName in inputCopy.services) {
      const service = inputCopy.services[serviceName];
      if (!service) continue;

      const built = this.buildService(service, publicationForm, appUrn, hasMultipleServices, privateAliases.get(serviceName), umbrel?.public_paths);

      if (built.labels) {
        built.labels = interpolateLabels(built.labels, appId);
      }

      const own = this.selinux?.overrides[serviceName];
      if (
        this.selinux &&
        [built, own].some((service) => usesServerFiles(service, this.selinux?.dataToo === true)) &&
        !chosenLabel(built.security_opt) &&
        !(isRecord(own) && chosenLabel(own.security_opt))
      )
        built.security_opt = [...(Array.isArray(built.security_opt) ? built.security_opt : []), 'label=disable'];

      inputCopy.services[serviceName] = built;
      delete inputCopy.services[serviceName]?.['x-runtipi'];
    }

    // @ts-expect-error - not needed in the generated compose file
    delete inputCopy['x-runtipi'];

    inputCopy.networks = inputCopy.networks || {};
    inputCopy.networks.tipi_main_network = {
      name: appNetwork(),
      external: true,
    };

    if (hasMultipleServices) {
      inputCopy.networks[`${appName}_${appStoreId}_network`] = {
        ipam: {
          config: [{ subnet }],
        },
      };
    }

    const header = ['# This file is generated by Orbis.', '# Manual changes will be overwritten.', '', ''].join('\n');

    return header + yaml.stringify(inputCopy, { nullStr: '' });
  };
}
