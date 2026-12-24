import { type } from 'arktype';
import type { DynamicCompose, Service } from '../../dynamic-compose.js';

const ulimit = type.or('number', type({ soft: 'number', hard: 'number' })).optional();

export const serviceSchemaV1 = type({
  image: 'string',
  name: 'string',
  internalPort: type.or('string', 'number').optional(),
  isMain: 'boolean?',
  networkMode: 'string?',
  extraHosts: 'string[]?',
  ulimits: type({ nproc: ulimit, nofile: ulimit, core: ulimit, memlock: ulimit }).optional(),
  addToMainNetwork: 'boolean?',
  addPorts: type({
    containerPort: type.or('string', 'number'),
    hostPort: type.or('string', 'number'),
    udp: 'boolean?',
    tcp: 'boolean?',
    interface: 'string?',
  })
    .array()
    .optional(),
  command: type.or('string', 'string[]').optional(),
  volumes: type({
    hostPath: 'string',
    containerPath: 'string',
    readOnly: 'boolean?',
    shared: 'boolean?',
    private: 'boolean?',
  })
    .array()
    .optional(),
  environment: type({ '[string]': type.or('string', 'number') }).optional(),
  sysctls: type({ '[string]': 'number' }).optional(),
  healthCheck: type({
    test: 'string | string[]',
    interval: 'string?',
    timeout: 'string?',
    retries: 'number?',
    startInterval: 'string?',
    startPeriod: 'string?',
  }).optional(),
  dependsOn: type
    .or(
      'string[]',
      type({
        '[string]': type({
          condition: type("'service_healthy' | 'service_started' | 'service_completed_successfully'"),
        }),
      }),
    )
    .optional(),
  capAdd: 'string[]?',
  deploy: type({
    resources: {
      limits: type({
        cpus: 'string?',
        memory: 'string?',
        pids: 'number?',
      }).optional(),
      reservations: type({
        cpus: 'string?',
        memory: 'string?',
        devices: type({
          capabilities: 'string[]',
          driver: 'string?',
          count: type.or(type("'all'"), 'number').optional(),
          deviceIds: 'string[]?',
        }).array(),
      }).optional(),
    },
  }).optional(),
  hostname: 'string?',
  devices: 'string[]?',
  entrypoint: type.or('string', 'string[]').optional(),
  pid: 'string?',
  privileged: 'boolean?',
  tty: 'boolean?',
  user: 'string?',
  workingDir: 'string?',
  shmSize: 'string?',
  capDrop: 'string[]?',
  logging: type({
    driver: 'string',
    options: type({ '[string]': 'string' }).optional(),
  }).optional(),
  readOnly: 'boolean?',
  securityOpt: 'string[]?',
  stopSignal: 'string?',
  stopGracePeriod: 'string?',
  stdinOpen: 'boolean?',
  extraLabels: type({ '[string]': type.or('string', 'boolean') }).optional(),
  dns: type.or('string', 'string[]').optional(),
});

export const dynamicComposeSchemaV1 = type({
  schemaVersion: 'undefined?',
  services: serviceSchemaV1.array(),
  overrides: type({
    architecture: type("'arm64' | 'amd64'").optional(),
    services: type(serviceSchemaV1).partial().array(),
  })
    .array()
    .optional(),
});

type ServiceV1 = typeof serviceSchemaV1.infer;
type DynamicComposeV1 = typeof dynamicComposeSchemaV1.infer;

const serviceV1ToLatest = ({ environment, addPorts, ...rest }: Partial<ServiceV1>): Service =>
  ({
    ...rest,
    ...(environment && { environment: Object.entries(environment).map(([key, value]) => ({ key, value })) }),
    ...(addPorts && {
      addPorts: addPorts.map((port) => ({ ...port, containerPort: Number(port.containerPort), hostPort: Number(port.hostPort) })),
    }),
  }) as Service;

export const composeV1ToLatest = ({ services, overrides }: DynamicComposeV1): DynamicCompose => ({
  schemaVersion: 2,
  services: services.map(serviceV1ToLatest),
  overrides: overrides?.map(({ architecture, services }) => ({ architecture, services: services.map(serviceV1ToLatest) })),
});
