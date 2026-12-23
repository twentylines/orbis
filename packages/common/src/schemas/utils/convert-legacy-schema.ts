import { type } from 'arktype';
import { type DynamicCompose, dynamicComposeUnion, MIN_SCHEMA_VERSION, type Service } from '../dynamic-compose.js';
import { composeV1ToLatest, type dynamicComposeSchemaV1 } from './converters/v1.js';
import { dynamicComposeSchemaYaml, type DynamicComposeSchemaYaml, type ServiceSchema, type ServicesSchema } from '../compose-yaml.js';

type ParsedCompose = DynamicCompose & { _schemaVersion: number };

export const parseComposeJson = (data: unknown): ParsedCompose => {
  const parsed = dynamicComposeUnion(data);

  if (parsed instanceof type.errors) {
    throw parsed;
  }

  const schemaVersion = 'schemaVersion' in parsed && typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1;

  if (schemaVersion < MIN_SCHEMA_VERSION) {
    throw new Error('COMPOSE_ERROR_SCHEMA_TOO_OLD');
  }

  if (schemaVersion === 1) {
    const parsedV1 = parsed as typeof dynamicComposeSchemaV1.infer;
    const mainServiceName = parsedV1.services.find((s) => s.isMain)?.name;
    console.warn(
      `${mainServiceName} is using deprecated schema version 1 or missing schemaVersion. Please update the compose schema to the latest version. https://runtipi.io/docs/reference/dynamic-compose`,
    );

    const converted = composeV1ToLatest(parsedV1);
    return { ...converted, _schemaVersion: 1 } as ParsedCompose;
  }

  return { ...parsed, _schemaVersion: schemaVersion } as ParsedCompose;
};

// The order is the order services are written in to a compose file.
const serviceFields = {
  image: 'image',
  restart: 'restart',
  command: 'command',
  entrypoint: 'entrypoint',
  user: 'user',
  hostname: 'hostname',
  workingDir: 'working_dir',
  addPorts: 'ports',
  volumes: 'volumes',
  environment: 'environment',
  dependsOn: 'depends_on',
  networkMode: 'network_mode',
  extraHosts: 'extra_hosts',
  extraLabels: 'labels',
  healthCheck: 'healthcheck',
  deploy: 'deploy',
  ulimits: 'ulimits',
  shmSize: 'shm_size',
  stdinOpen: 'stdin_open',
  tty: 'tty',
  privileged: 'privileged',
  capAdd: 'cap_add',
  capDrop: 'cap_drop',
  securityOpt: 'security_opt',
  readOnly: 'read_only',
  stopSignal: 'stop_signal',
  stopGracePeriod: 'stop_grace_period',
  devices: 'devices',
  pid: 'pid',
  sysctls: 'sysctls',
  logging: 'logging',
  dns: 'dns',
};
const healthFields = {
  test: 'test',
  interval: 'interval',
  timeout: 'timeout',
  retries: 'retries',
  startPeriod: 'start_period',
  startInterval: 'start_interval',
};
const metaFields = { internalPort: 'internal_port', addToMainNetwork: 'add_to_main_network', isMain: 'is_main' };
const propagations = ['rprivate', 'private', 'rshared', 'shared', 'rslave', 'slave'];

type Fields = Record<string, string>;
type Values = Record<string, unknown>;

const present = (values: Values): Values =>
  Object.fromEntries(
    Object.entries(values).filter(
      ([, value]) => value !== undefined && value !== null && (typeof value !== 'object' || Object.keys(value).length > 0),
    ),
  );

const toYaml = (values: Values | undefined, fields: Fields) =>
  values && present(Object.fromEntries(Object.entries(fields).map(([name, yaml]) => [yaml, values[name]])));

const fromYaml = (values: Values | undefined, fields: Fields) =>
  values && present(Object.fromEntries(Object.entries(fields).map(([name, yaml]) => [name, values[yaml]])));

const keyValue = (entry: string) => {
  const [key = '', ...value] = entry.split('=');
  return { key, value: value.join('=') };
};

const convertService = (service: Partial<Service>) => {
  const addPorts = service.addPorts?.flatMap(({ interface: iface, hostPort, containerPort, tcp, udp }) => {
    const port = `${iface ? `${iface}:` : ''}${hostPort}:${containerPort}`;
    return tcp || udp ? [...(tcp ? [`${port}/tcp`] : []), ...(udp ? [`${port}/udp`] : [])] : [port];
  });

  const volumes = service.volumes?.map(({ hostPath, containerPath, readOnly, bind, shared, private: isPrivate }) => {
    const options = [readOnly && 'ro', shared ? 'z' : isPrivate && 'Z', bind?.propagation].filter(Boolean);
    return [hostPath, containerPath, ...(options.length ? [options.join(',')] : [])].join(':');
  });

  return present({
    ...toYaml(
      {
        ...service,
        addPorts,
        volumes,
        environment: service.environment?.map(({ key, value }) => `${key}=${value}`),
        healthCheck: toYaml(service.healthCheck, healthFields),
      },
      serviceFields,
    ),
    'x-runtipi': toYaml(service, metaFields),
  }) as ServiceSchema;
};

const portNumber = (port: string) => (Number.isNaN(Number(port)) ? port : Number(port));

const convertServiceFromYaml = (name: string, service: Partial<ServiceSchema>): Partial<Service> => {
  const s = service as Values;

  const ports = (s.ports as string[] | undefined)?.map((entry) => {
    const parts = entry.split(':');
    const iface = parts.length === 3 ? parts.shift() : undefined;
    const [hostPort = '', target = ''] = parts;
    const [containerPort = '', protocol] = target.split('/');
    return {
      interface: iface,
      hostPort: portNumber(hostPort),
      containerPort: portNumber(containerPort),
      tcp: protocol === undefined || protocol === 'tcp',
      udp: protocol === undefined || protocol === 'udp',
    };
  });

  const volumes = (s.volumes as string[] | undefined)?.map((entry) => {
    const [hostPath = '', containerPath = '', flags = ''] = entry.split(':');
    const options = flags.split(',');
    const propagation = options.find((option) => propagations.includes(option));
    return {
      hostPath,
      containerPath,
      ...(options.includes('ro') && { readOnly: true }),
      ...(options.includes('z') && { shared: true }),
      ...(options.includes('Z') && { private: true }),
      ...(propagation && { bind: { propagation } }),
    };
  });

  const environment = Array.isArray(s.environment)
    ? s.environment.map(keyValue)
    : s.environment
      ? Object.entries(s.environment).map(([key, value]) => ({ key, value }))
      : undefined;

  const labels = Array.isArray(s.labels) ? Object.fromEntries(s.labels.map(keyValue).map(({ key, value }) => [key, value])) : s.labels;

  return {
    name,
    ...fromYaml(
      { ...s, ports, volumes, environment, labels, healthcheck: fromYaml(s.healthcheck as Values | undefined, healthFields) },
      serviceFields,
    ),
    ...fromYaml(s['x-runtipi'] as Values | undefined, metaFields),
  };
};

export const convertLegacyToYaml = (data: unknown) => {
  if (!data) {
    return { services: {} } as DynamicComposeSchemaYaml;
  }
  const legacy = parseComposeJson(data);

  const newCompose: DynamicComposeSchemaYaml = {
    'x-runtipi': {
      schema_version: 2,
    },
    services: {},
  };

  legacy.services.forEach((service) => {
    newCompose.services[service.name] = convertService(service);
  });

  if (legacy.overrides && legacy.overrides.length > 0) {
    const overrides = legacy.overrides
      .map((override) => {
        const overrideServices: ServicesSchema = {};
        override.services.forEach((service) => {
          if (service.name) {
            overrideServices[service.name] = convertService(service);
          }
        });

        if (Object.keys(overrideServices).length === 0) {
          return undefined;
        }

        return {
          architecture: override.architecture as 'arm64' | 'amd64',
          services: overrideServices,
        };
      })
      .filter((o) => o !== undefined);

    if (overrides.length > 0) {
      newCompose['x-runtipi'] = {
        schema_version: 2,
        overrides: overrides,
      };
    }
  }

  return newCompose;
};

export const convertYamlToLegacy = (data: unknown) => {
  const parsed = dynamicComposeSchemaYaml(data);

  if (parsed instanceof type.errors) {
    throw parsed.summary;
  }

  const yaml = parsed as DynamicComposeSchemaYaml;

  const services = Object.entries(yaml.services).map(([name, service]) => convertServiceFromYaml(name, service));

  const legacy: DynamicCompose = {
    schemaVersion: 2,
    services: services as Service[],
  };

  const runtipiMeta = yaml['x-runtipi'];
  if (runtipiMeta?.overrides) {
    legacy.overrides = runtipiMeta.overrides.map((override) => ({
      architecture: override.architecture,
      services: Object.entries(override.services).map(
        ([name, service]) => convertServiceFromYaml(name, service as ServiceSchema) as Partial<Service>,
      ),
    }));
  }

  return legacy;
};
