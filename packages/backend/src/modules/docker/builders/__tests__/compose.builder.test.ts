import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';
import type Dockerode from 'dockerode';
import * as published from '../../published-ports';
import { portConflict, publishedPorts } from '../../published-ports';
import { DockerComposeBuilder } from '../compose.builder';
import { createAppUrn } from '@/common/helpers/app-helpers';
import type { DynamicComposeSchemaYaml } from '@runtipi/common/schemas';

const kept = vi.hoisted(() => vi.fn(async () => false));
vi.mock('../../container-labels', () => ({ keptFromContainers: kept }));

const urn = createAppUrn('nginx', 'store-id');
const subnet = '10.128.1.0/24';

describe('DockerComposeBuilder', () => {
  let composeBuilder: DockerComposeBuilder;

  const exposedForm = { openPort: true, domain: 'hello.com', exposed: true };
  const mainDoc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
    x-runtipi:
      is_main: true
      internal_port: 80
`;
  const build = (doc: string, form: Parameters<DockerComposeBuilder['getDockerCompose']>[1] = exposedForm, architecture?: string) =>
    yaml.parse(composeBuilder.getDockerCompose(yaml.parse(doc), form, urn, subnet, architecture));

  beforeEach(() => {
    composeBuilder = new DockerComposeBuilder();
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    'example.com',
    'sub.example.com',
    'app.example',
    'app.internal',
    'app.localdomain',
    'orbis.invalid',
    'jellyfin.tipi.local',
    '192.168.0.10',
    '192.168.0.10:8091',
    '[::1]',
    '[::ffff:192.168.0.10]',
    'media.mydomain.net:8091',
    '192.0.2.42:8080',
    'media.mydomain.net',
  ])('only enables public certificate requests for a public host (%s)', (domain) => {
    const input: DynamicComposeSchemaYaml = {
      'x-runtipi': { schema_version: 2 },
      services: { web: { image: 'nginx', 'x-runtipi': { is_main: true, internal_port: 80 } } },
    };
    const labels = yaml.parse(composeBuilder.getDockerCompose(input, { exposed: true, domain }, urn, subnet)).services.web.labels;
    const tls = 'traefik.http.routers.nginx-store-id.tls';
    if (domain === 'media.mydomain.net') expect(labels[`${tls}.certresolver`]).toBe('myresolver');
    else {
      expect(labels[tls]).toBe(true);
      expect(labels[`${tls}.certresolver`]).toBeUndefined();
    }
  });

  describe('Variable interpolation', () => {
    it('should replace {{RUNTIPI_APP_ID}} in label values', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
    labels:
      runtipi.app_id: '{{RUNTIPI_APP_ID}}'
`;

      const result = build(doc);
      expect(result.services.web.labels['runtipi.app_id']).toBe('nginx-store-id');
    });

    it('should replace {{ RUNTIPI_APP_ID }} with spaces in label values', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
    labels:
      runtipi.app_id: '{{ RUNTIPI_APP_ID }}'
`;

      const result = build(doc);
      expect(result.services.web.labels['runtipi.app_id']).toBe('nginx-store-id');
    });

    it('should replace {{RUNTIPI_APP_ID}} in label keys', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
    labels:
      '{{RUNTIPI_APP_ID}}': 'value'
`;

      const result = build(doc);
      expect(result.services.web.labels['nginx-store-id']).toBe('value');
    });

    it('should replace multiple {{RUNTIPI_APP_ID}} occurrences', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
    labels:
      test: '{{RUNTIPI_APP_ID}}-{{RUNTIPI_APP_ID}}'
`;

      const result = build(doc);
      expect(result.services.web.labels.test).toBe('nginx-store-id-nginx-store-id');
    });

    it('should not replace non-string label values', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
    labels:
      numeric_label: 123
      boolean_label: true
`;

      const result = build(doc);
      expect(result.services.web.labels.numeric_label).toBe(123);
      expect(result.services.web.labels.boolean_label).toBe(true);
    });
  });

  describe('Architecture overrides', () => {
    it('preserves advanced service options and external resources after applying the selected override', () => {
      const source: DynamicComposeSchemaYaml = {
        services: {
          web: {
            image: 'nginx:alpine',
            profiles: ['web'],
            env_file: [{ path: './settings.env', required: false }],
            networks: { private: { aliases: ['fixture-web'] } },
            ports: [{ target: 80, published: 18080, protocol: 'tcp' }],
            volumes: [{ type: 'volume', source: 'appdata', target: '/data', volume: { nocopy: true } }],
            'x-runtipi': { is_main: true, internal_port: 80 },
          },
        },
        networks: { private: { external: true } },
        volumes: { appdata: { external: true } },
        'x-runtipi': {
          schema_version: 2,
          overrides: [{ architecture: 'arm64', services: { web: { image: 'nginx:stable', profiles: ['arm'] } } }],
        },
      };
      const result = yaml.parse(composeBuilder.getDockerCompose(source, {}, urn, subnet, 'arm64'));
      expect(result.services.web).toMatchObject({
        image: 'nginx:stable',
        profiles: ['arm'],
        env_file: source.services.web?.env_file,
        networks: source.services.web?.networks,
        ports: source.services.web?.ports,
        volumes: source.services.web?.volumes,
      });
      expect(result.volumes).toEqual(source.volumes);
      expect(result.networks.private).toEqual({ external: true });
      expect(source.services.web?.profiles).toEqual(['web']);
    });

    it('should merge architecture-specific overrides', () => {
      const doc = `
services:
  web:
    image: nginx:alpine
x-runtipi:
  overrides:
    - architecture: arm64
      services:
        web:
          image: nginx:arm64
`;

      const result = build(doc, exposedForm, 'arm64');
      expect(result.services.web.image).toBe('nginx:arm64');
    });

    it('should not merge overrides for different architecture', () => {
      const doc = `
services:
  web:
    image: nginx:alpine
x-runtipi:
  overrides:
    - architecture: arm64
      services:
        web:
          image: nginx:arm64
`;

      const result = build(doc, exposedForm, 'amd64');
      expect(result.services.web.image).toBe('nginx:alpine');
    });
  });

  describe('Restart policy preservation', () => {
    it('should preserve restart policy from YAML', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
    restart: always
`;

      const result = build(doc);
      expect(result.services.web.restart).toBe('always');
    });

    it('should add default restart: unless-stopped if not specified', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
`;

      const result = build(doc);
      expect(result.services.web.restart).toBe('unless-stopped');
    });

    it('keeps native restart defaults even for a service another waits for', () => {
      const result = build(`x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
    depends_on:
      setup:
        condition: service_completed_successfully
      own:
        condition: service_completed_successfully
      db:
        condition: service_started
  setup:
    image: nginx:alpine
  own:
    image: nginx:alpine
    restart: on-failure
  db:
    image: nginx:alpine
`);
      const restart = Object.entries(result.services as Record<string, { restart: string }>).map(([name, service]) => [name, service.restart]);
      expect(Object.fromEntries(restart)).toEqual({ web: 'unless-stopped', setup: 'unless-stopped', own: 'on-failure', db: 'unless-stopped' });
    });
  });

  describe('Network configuration', () => {
    it.each([undefined, '', 'orbis_test_main'])('keeps external network and proxy routing together for override %j', (override) => {
      vi.stubEnv('RUNTIPI_DOCKER_NETWORK', override);
      const input: DynamicComposeSchemaYaml = {
        'x-runtipi': { schema_version: 2 },
        services: {
          web: { image: 'nginx:alpine', 'x-runtipi': { is_main: true, internal_port: 80 } },
          db: { image: 'postgres:alpine' },
        },
      };
      const generated = yaml.parse(composeBuilder.getDockerCompose(input, { exposed: true, exposedLocal: true, enableAuth: true }, urn, subnet));
      const selected = override || 'runtipi_tipi_main_network';
      expect(generated.networks.tipi_main_network).toEqual({ name: selected, external: true });
      expect(generated.services.web.labels['traefik.docker.network']).toBe(selected);
      expect(generated.services.web.labels['traefik.http.routers.nginx-store-id.middlewares']).toBe('runtipi');
      expect(generated.services.web.labels['traefik.http.routers.nginx-store-id-local.middlewares']).toBe('runtipi');
      expect(generated.services.db.networks).not.toHaveProperty('tipi_main_network');
      expect(input.networks).toBeUndefined();
    });

    it('should add app-specific network for multi-service apps', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
  db:
    image: postgres
`;

      const result = build(doc);
      expect(result.networks['nginx_store-id_network']).toBeDefined();
      expect(result.networks['nginx_store-id_network'].ipam).toBeDefined();
      expect(result.networks['nginx_store-id_network'].ipam.config[0].subnet).toBe(subnet);
    });

    it('should add tipi_main_network when is_main is true', () => {
      const result = build(mainDoc);
      expect(result.networks.tipi_main_network).toBeDefined();
      expect(result.networks.tipi_main_network.name).toBe('runtipi_tipi_main_network');
      expect(result.networks.tipi_main_network.external).toBe(true);
    });

    it('should add tipi_main_network when add_to_main_network is true', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
    x-runtipi:
      add_to_main_network: true
`;

      const result = build(doc);
      expect(result.networks.tipi_main_network).toBeDefined();
    });
  });

  describe('Port configuration', () => {
    const mainPort = '${APP_PORT}:80';
    const composeWithPorts = (ports: unknown[]): DynamicComposeSchemaYaml => ({
      'x-runtipi': { schema_version: 2 },
      services: { web: { image: 'nginx:alpine', ports, 'x-runtipi': { is_main: true, internal_port: 80 } } },
    });
    const generatedPorts = (ports: unknown[], port?: number) =>
      yaml.parse(composeBuilder.getDockerCompose(composeWithPorts(ports), { openPort: true, port }, urn, subnet)).services.web.ports;

    describe('Orbis bridge with loopback-only publishing', () => {
      const address = '192.168.1.20';
      const bridge = {
        Name: 'runtipi_tipi_main_network',
        Driver: 'bridge',
        Internal: false,
        Labels: { 'orbis.managed': 'true' },
        Options: { 'com.docker.network.bridge.host_binding_ipv4': '127.0.0.1' },
      };
      const docker = (network: object) => ({ getNetwork: () => ({ inspect: async () => network }) }) as unknown as Dockerode;

      it('keeps local access and publishes only the requested web port to the LAN', async () => {
        composeBuilder = await DockerComposeBuilder.forApp(docker(bridge), { openPort: true }, address, '/none');
        const bindings = [`127.0.0.1:${mainPort}`, `${address}:${mainPort}`];
        expect(generatedPorts([])).toEqual(bindings);
        expect(generatedPorts([mainPort, '5432:5432'])).toEqual([...bindings, '5432:5432']);
        expect(generatedPorts([`127.0.0.1:${mainPort}`])).toEqual([`127.0.0.1:${mainPort}`]);
        expect(generatedPorts(['$APP_PORT:80/tcp'])).toEqual(['127.0.0.1:$APP_PORT:80/tcp', `${address}:$APP_PORT:80`]);
        const mapping = { published: '8080', target: 80, name: 'web' };
        expect(generatedPorts([mapping], 8080)).toEqual([{ ...mapping, host_ip: '127.0.0.1' }, `${address}:8080:80`]);
        expect(generatedPorts(['8080-8082:80-82'], 8080)).toEqual(['8080-8082:80-82']);
        const explicit = { host_ip: '127.0.0.1', published: '8080', target: 80 };
        expect(generatedPorts([explicit], 8080)).toEqual([explicit]);
        const closed = composeBuilder.getDockerCompose(composeWithPorts([]), { openPort: false }, urn, subnet);
        expect(yaml.parse(closed).services.web.ports).toEqual([]);
      });

      it('leaves normal bridges, unmanaged networks and explicit network policies alone', async () => {
        for (const override of [{ Options: {} }, { Labels: {} }, { Internal: true }, { Driver: 'overlay' }, { Name: 'other' }]) {
          composeBuilder = await DockerComposeBuilder.forApp(docker({ ...bridge, ...override }), { openPort: true }, address, '/none');
          expect(generatedPorts([])).toEqual([mainPort]);
        }
      });

      it('never selects a public, loopback or tailnet address or bypasses authentication', async () => {
        for (const ip of ['203.0.113.10', '0.0.0.0', '127.0.0.1', '100.64.0.20', '10.500.1.1']) {
          composeBuilder = await DockerComposeBuilder.forApp(docker(bridge), { openPort: true }, ip, '/none');
          expect(generatedPorts([])).toEqual([mainPort]);
        }
        composeBuilder = await DockerComposeBuilder.forApp(docker(bridge), { openPort: true, enableAuth: true }, address, '/none');
        expect(generatedPorts([])).toEqual([mainPort]);
      });
    });

    describe('Docker with SELinux', () => {
      beforeEach(() => kept.mockReset().mockResolvedValue(false));
      const docker = (...SecurityOptions: string[]) => ({ info: async () => ({ SecurityOptions }) }) as unknown as Dockerode;
      const socket = '/var/run/docker.sock:/var/run/docker.sock';
      const options = async (
        volumes: unknown[],
        user?: string,
        given?: string[],
        engine = docker('name=seccomp,profile=builtin', 'name=selinux'),
      ) => {
        const input = composeWithPorts([]);
        const web = { ...input.services.web, volumes, ...(given && { security_opt: given }) };
        const builder = await DockerComposeBuilder.forApp(engine, {}, '192.168.1.20', '/none', user);
        const compose = { ...input, services: { web } } as DynamicComposeSchemaYaml;
        return yaml.parse(builder.getDockerCompose(compose, {}, urn, subnet)).services.web.security_opt;
      };

      it.each([
        [socket],
        ['/etc/localtime:/etc/localtime:ro'],
        ['${MEDIA_FOLDER}:/media'],
        ['${ROOT_FOLDER_HOST}/media/data/music:/music:ro'],
        ['${ROOT_FOLDER_HOST}/../secret:/x'],
        [{ type: 'bind', source: '/', target: '/server' }],
      ])('lets an app use the files of the server it names (%j)', async (volume) => {
        expect(await options([volume])).toEqual(['label=disable']);
        expect(await options([volume], undefined, undefined, docker('name=seccomp'))).toBeUndefined();
      });

      it('leaves an app with its own folders closed off', async () => {
        const own = ['${APP_DATA_DIR}/data:/data', '$APP_DATA_DIR/x:/x', 'cache:/cache', '/anonymous'];
        expect(await options([...own, { type: 'volume', source: 'cache', target: '/c' }])).toBeUndefined();
        kept.mockResolvedValue(true);
        expect(await options(own)).toEqual(['label=disable']);
        expect(await options(['cache:/cache'])).toBeUndefined();
      });

      it('looks at the own Compose file too and never overrules a chosen label', async () => {
        const mine = (extra = '') => `services:\n  web:\n    volumes: ['/mnt/films:/films']\n${extra}`;
        expect(await options([], mine())).toEqual(['label=disable']);
        expect(await options([], mine("    security_opt: ['label=type:films_t']\n"))).toBeUndefined();
        expect(await options([socket], undefined, ['label:type:spc_t'])).toEqual(['label:type:spc_t']);
        expect(await options([socket], undefined, ['no-new-privileges:true'])).toEqual(['no-new-privileges:true', 'label=disable']);
        expect(await options([], 'services: [')).toBeUndefined();
        expect(await options([], "services: { web: { devices: ['/dev/ttyUSB0'] } }")).toEqual(['label=disable']);
      });
    });

    it.each([
      mainPort,
      '$APP_PORT:80/tcp',
      '127.0.0.1:${APP_PORT}:80',
      '::1:${APP_PORT}:80',
      '[::1]:${APP_PORT}:80/tcp',
      '${INTERNAL_IP}:${APP_PORT}:80',
      '${BIND_IP:-127.0.0.1}:${APP_PORT:-8080}:80',
    ])('does not widen or repeat an existing TCP mapping %s', (binding) => {
      expect(generatedPorts([binding])).toEqual([binding]);
    });

    it.each([
      ['127.0.0.1:8080:80/tcp', 8080],
      ['[::1]:8080-8081:80-81', 8080],
      ['8080-8082:79-81', 8081],
    ] as const)('recognizes a matching selected numeric port in %s', (binding, selected) => {
      expect(generatedPorts([binding], selected)).toEqual([binding]);
    });

    it.each([
      '${APP_PORT}:80/udp',
      '127.0.0.1:${APP_PORT}:80/udp',
      '[::1]:${APP_PORT}:80/udp',
      '${APP_PORT}:81',
      '${OTHER_PORT}:80',
      '80:${APP_PORT}',
      '80:8080',
      '8081:80',
      '8080-8082:80',
      'invalid:${APP_PORT}:80',
      '80',
    ])('still publishes TCP for a different or unproven mapping %s', (binding) => {
      expect(generatedPorts([binding], 8080)).toEqual([binding, mainPort]);
    });

    it('does not infer an app default from a literal mapping when no selected port is available', () => {
      expect(generatedPorts(['8080:80'])).toEqual(['8080:80', mainPort]);
    });

    it('keeps the existing loopback publication when the app uses its default host port', () => {
      const binding = { target: 80, published: '8080', host_ip: '127.0.0.1' };
      const compose = composeWithPorts([binding]);
      const form = { openPort: true };
      const info = { port: 8080, form_fields: [] };
      const defaults = composeBuilder.getDockerCompose(compose, form, urn, subnet, 'arm64', info);
      expect(yaml.parse(defaults).services.web.ports).toEqual([binding]);
      expect(form).toEqual({ openPort: true });
      const olderPackage = composeBuilder.getDockerCompose(compose, form, urn, subnet, 'arm64', { port: 8080 });
      expect(yaml.parse(olderPackage).services.web.ports).toEqual([binding]);

      const changed = composeBuilder.getDockerCompose(compose, { ...form, port: 8081 }, urn, subnet, 'arm64', info);
      expect(yaml.parse(changed).services.web.ports).toEqual([binding, mainPort]);

      const override = {
        ...info,
        form_fields: [{ type: 'number' as const, label: 'Port', env_variable: 'APP_PORT', default: 8081, required: false }],
      };
      const customized = composeBuilder.getDockerCompose(compose, form, urn, subnet, 'arm64', override);
      expect(yaml.parse(customized).services.web.ports).toEqual([binding, mainPort]);
    });

    it('preserves long-form TCP address and other Compose options', () => {
      const binding = { target: 80, published: '${APP_PORT}', host_ip: '127.0.0.1', app_protocol: 'http', name: 'admin', mode: 'host' };
      expect(generatedPorts([binding])).toEqual([binding]);
      const selected = { ...binding, published: '8080', host_ip: '::1', protocol: 'tcp' };
      expect(generatedPorts([selected], 8080)).toEqual([selected]);
    });

    it('retains a long-form UDP binding and does not mistake automatic allocation for the selected port', () => {
      const udp = { target: 80, published: '${APP_PORT}', host_ip: '127.0.0.1', protocol: 'udp' };
      const automatic = { target: 80, mode: 'host' };
      expect(generatedPorts([udp, automatic], 8080)).toEqual([udp, automatic, mainPort]);
    });

    it('checks the winning architecture-specific bindings after array replacement', () => {
      const compose = composeWithPorts([mainPort]);
      const arm = { target: 80, published: '${APP_PORT}', host_ip: '::1' };
      compose['x-runtipi'].overrides = [{ architecture: 'arm64', services: { web: { image: 'nginx:arm64', ports: [arm] } } }];
      const command = (architecture: string) =>
        yaml.parse(composeBuilder.getDockerCompose(compose, { openPort: true }, urn, subnet, architecture)).services.web;

      expect(command('arm64')).toMatchObject({ image: 'nginx:arm64', ports: [arm] });
      expect(command('amd64')).toMatchObject({ image: 'nginx:alpine', ports: [mainPort] });
      expect(compose.services.web?.ports).toEqual([mainPort]);
    });

    it('should add port when is_main and openPort are set', () => {
      const result = build(mainDoc);
      expect(result.services.web.ports).toContain('${APP_PORT}:80');
    });

    it('should not add port when openPort is false', () => {
      const result = build(mainDoc, { openPort: false, domain: 'hello.com', exposed: true });
      expect(result.services.web.ports).toBeUndefined();
    });
  });

  describe('Traefik labels', () => {
    it('should add Traefik labels when exposed is true', () => {
      const result = build(mainDoc);
      expect(result.services.web.labels).toBeDefined();
      expect(result.services.web.labels['runtipi.managed']).toBe('true');
      expect(result.services.web.labels['runtipi.appurn']).toBe(urn);
    });

    it('should add Traefik labels when exposedLocal is true', () => {
      const result = build(mainDoc, { openPort: false, domain: 'hello.com', exposedLocal: true });
      expect(result.services.web.labels).toBeDefined();
    });

    it('should not add Traefik labels when not exposed', () => {
      const result = build(mainDoc, { openPort: false, domain: 'hello.com', exposed: false, exposedLocal: false });
      // Should only have runtipi labels, not Traefik labels
      expect(result.services.web.labels['runtipi.managed']).toBe('true');
      expect(result.services.web.labels['runtipi.appurn']).toBe(urn);
      expect(result.services.web.labels['traefik.enable']).toBeUndefined();
    });
  });

  describe('x-runtipi metadata', () => {
    it('should remove x-runtipi from services', () => {
      const result = build(mainDoc);
      expect(result.services.web['x-runtipi']).toBeUndefined();
    });

    it('should remove x-runtipi from root', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
`;

      const result = build(doc);
      expect(result['x-runtipi']).toBeUndefined();
    });
  });

  describe('Complete compose file', () => {
    it('should build a complete docker-compose.yml', () => {
      const doc = `x-runtipi:
  schema-version: 2

services:
  web:
    image: nginx:alpine
    restart: always
    labels:
      test: '{{RUNTIPI_APP_ID}}'
    x-runtipi:
      is_main: true
      internal_port: 80
  db:
    image: postgres
`;

      const result = build(doc);

      // Check service configuration
      expect(result.services.web.image).toBe('nginx:alpine');
      expect(result.services.web.restart).toBe('always');
      expect(result.services.web.labels.test).toBe('nginx-store-id');
      expect(result.services.web.labels['runtipi.managed']).toBe('true');
      expect(result.services.web.labels['runtipi.appurn']).toBe(urn);
      expect(result.services.web['x-runtipi']).toBeUndefined();

      // Check networks
      expect(result.networks['nginx_store-id_network']).toBeDefined();
      expect(result.networks.tipi_main_network).toBeDefined();

      // Check root x-runtipi removed
      expect(result['x-runtipi']).toBeUndefined();
    });

    it('should preserve empty named volumes without rendering null', () => {
      const doc = `services:
  web:
    image: nginx:alpine
volumes:
  nginx_logs:
`;

      const parsed = yaml.parse(doc);
      const result = composeBuilder.getDockerCompose(parsed, { openPort: true, domain: 'hello.com', exposed: true }, urn, subnet);

      expect(result).toContain(`volumes:
  nginx_logs:
`);
      expect(result).not.toContain('nginx_logs: null');
    });
  });

  it('only requests host addresses for DNS bindings, including architecture overrides', async () => {
    vi.stubEnv('ORBIS_HOST_SOCKET', '/fixture');
    const listen = vi.spyOn(published, 'listeners').mockResolvedValue({ addresses: ['10.0.0.1'], listeners: [] });
    try {
      const build = (source: DynamicComposeSchemaYaml) =>
        DockerComposeBuilder.forApp({} as Dockerode, {}, '', '/data', undefined, undefined, undefined, source);
      const web = { image: 'web', ports: ['8888:80'] };
      await build({ services: { web }, 'x-runtipi': { schema_version: 2 } });
      expect(listen).not.toHaveBeenCalled();
      await build({ services: { web: { ...web, ports: ['53:53/udp'] } }, 'x-runtipi': { schema_version: 2 } });
      await build({
        services: { web },
        'x-runtipi': {
          schema_version: 2,
          overrides: [{ architecture: 'arm64', services: { web: { ...web, ports: [{ published: 53, target: 53 }] } } }],
        },
      });
      expect(listen).toHaveBeenCalledTimes(2);
    } finally {
      listen.mockRestore();
    }
  });

  it('keeps the DNS stub and libvirt working, and detects a conflict on the LAN', async () => {
    const stub = { address: '127.0.0.53', port: 53, protocol: 'udp', stub: true };
    const bridge = { address: '192.168.122.1', port: 53, protocol: 'tcp', program: 'dnsmasq' };
    const addresses = ['10.0.0.42', '100.68.0.5', 'fd00::1'];
    composeBuilder = await DockerComposeBuilder.forApp({} as Dockerode, {}, '', '/data', undefined, { addresses, listeners: [stub, bridge] });
    const result = build(
      'services: {web: {image: dns, ports: ["${NETWORK_INTERFACE:-0.0.0.0}:53:53/udp", {published: 53, target: 53}, "127.0.0.1:9000:80"]}}',
    );
    const ports = publishedPorts(result);
    expect(ports.filter((p) => p.port === 53)).toHaveLength(6);
    expect(ports.filter((p) => p.protocol === 'udp').map((p) => p.address)).toEqual(addresses);
    expect(portConflict(urn, ports, [stub, bridge]).holder).toBeUndefined();
    const lan = { ...bridge, address: '10.0.0.42' };
    expect(portConflict(urn, ports, [stub, bridge, lan]).holder).toBe(lan);
    expect(ports.at(-1)?.address).toBe('127.0.0.1');
  });

  describe('Network mode exclusivity', () => {
    it('should not add networks when network_mode is set to host', () => {
      const doc = `services:
  web:
    image: nginx:alpine
    network_mode: host
`;

      const result = build(doc);
      expect(result.services.web.networks).toEqual({});
    });

    it('should not add networks when network_mode is set to none', () => {
      const doc = `services:
  web:
    image: nginx:alpine
    network_mode: none
`;

      const result = build(doc);
      expect(result.services.web.networks).toEqual({});
    });

    it('should add networks normally when network_mode is not set', () => {
      const doc = `services:
  web:
    image: nginx:alpine
  db:
    image: postgres
`;

      const result = build(doc);
      expect(result.services.web.networks['nginx_store-id_network']).toBeDefined();
    });

    it('should NOT add internal app network for single-service apps', () => {
      const doc = `services:
  web:
    image: nginx:alpine
`;

      const result = build(doc);
      expect(result.services.web.networks['nginx_store-id_network']).toBeUndefined();
      expect(result.networks['nginx_store-id_network']).toBeUndefined();
    });

    it('should still add tipi_main_network for single-service exposed apps', () => {
      const doc = `services:
  web:
    image: nginx:alpine
    x-runtipi:
      is_main: true
      internal_port: 80
`;

      const result = build(doc);
      expect(result.services.web.networks.tipi_main_network).toBeDefined();
      expect(result.services.web.networks['nginx_store-id_network']).toBeUndefined();
    });

    it('should add internal app network for multi-service apps', () => {
      const doc = `services:
  web:
    image: nginx:alpine
  db:
    image: postgres
`;

      const result = build(doc);
      expect(result.services.web.networks['nginx_store-id_network']).toBeDefined();
      expect(result.services.db.networks['nginx_store-id_network']).toBeDefined();
      expect(result.networks['nginx_store-id_network']).toBeDefined();
    });

    it('should clear ports when network_mode is set', () => {
      const doc = `services:
  web:
    image: nginx:alpine
    network_mode: host
    ports:
      - "8080:80"
      - "1053:53/udp"
    x-runtipi:
      is_main: true
      internal_port: 80
`;

      const result = build(doc);
      expect(result.services.web.ports).toEqual([]);
      const ports = publishedPorts(result);
      expect(ports).toContainEqual(expect.objectContaining({ address: '', protocol: 'udp', port: 53, end: 53 }));
      expect(ports).toContainEqual(expect.objectContaining({ protocol: 'tcp', port: 80 }));
      expect(ports.some((p) => p.port === 1053 || p.port === 8080)).toBe(false);
    });
  });

  describe('Default restart policy', () => {
    it('should add default restart: unless-stopped when no restart specified', () => {
      const doc = `services:
  web:
    image: nginx:alpine
`;

      const result = build(doc);
      expect(result.services.web.restart).toBe('unless-stopped');
    });

    it('should preserve existing restart policy when specified', () => {
      const doc = `services:
  web:
    image: nginx:alpine
    restart: always
`;

      const result = build(doc);
      expect(result.services.web.restart).toBe('always');
    });

    it('should preserve restart: no when explicitly set', () => {
      const doc = `services:
  web:
    image: nginx:alpine
    restart: "no"
`;

      const result = build(doc);
      expect(result.services.web.restart).toBe('no');
    });
  });
});
