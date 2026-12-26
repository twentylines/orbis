import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '@/common/constants';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { AppStore } from '@/core/database/drizzle/types';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { AppValidationService } from '@/modules/app-lifecycle/services/app-validation.service';
import type { AppsRepository } from '@/modules/apps/apps.repository';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { DockerComposeBuilder } from '@/modules/docker/builders/compose.builder';
import type { AppUrn } from '@runtipi/common/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify, parse } from 'yaml';
import { withAppRepositoryCustody } from '../app-store-lock';
import { AppStoreFilesManager } from '../app-store-files-manager';
import { assertUmbrelRuntimeAccess, parseUmbrelYaml, translateUmbrelApp } from '../umbrel-catalog';
import { loadUmbrelPackage, readUmbrelFile } from '../umbrel-package';

const urn = 'recipe:umbrel' as AppUrn;
const manifest = {
  manifestVersion: 1,
  id: 'recipe',
  name: 'Recipe',
  tagline: 'Plan meals',
  version: '1.2.3',
  category: 'files',
  developer: 'Recipe team',
  repo: 'https://example.com/recipe',
  port: 9925,
  dependencies: [],
  gallery: ['https://example.com/recipe.png'],
};
const definition = {
  version: '3.7',
  services: {
    app_proxy: { environment: { APP_HOST: 'recipe_web_1', APP_PORT: 9000 } },
    web: { image: 'registry.example/recipe:1.2.3', environment: { PUID: 1000 }, volumes: ['${APP_DATA_DIR}/data:/app/data'] },
  },
};
const translate = (compose: unknown = definition, metadata: unknown = manifest) =>
  translateUmbrelApp({ manifest: stringify(metadata), compose: stringify(compose), urn, revision: 'assets' });
const web = (fields: Record<string, unknown>) => ({
  ...definition,
  services: { ...definition.services, web: { ...definition.services.web, ...fields } },
});
const proxied = (environment: Record<string, string>) => ({
  ...definition,
  services: { ...definition.services, app_proxy: { environment: { ...definition.services.app_proxy.environment, ...environment } } },
});
const packaged = (files: Record<string, string>, compose: unknown = definition, metadata: unknown = manifest) =>
  translateUmbrelApp({
    manifest: stringify(metadata),
    compose: stringify(compose),
    urn,
    revision: 'assets',
    files: new Map(Object.entries(files).map(([name, text]) => [name, Buffer.from(text)])),
  });
const reasons = (result: ReturnType<typeof translate>) => result.info.compatibility?.reasons ?? [];
const protectedForm = { openPort: false, enableAuth: true, exposedLocal: true };

describe('Umbrel package translation', () => {
  it('maps dependency-closed packages into existing Compose and protected routing', () => {
    const result = translate();
    if (!result.compose) throw new Error('Expected supported Compose');
    expect(result.info).toMatchObject({
      available: true,
      catalog_format: 'umbrel',
      categories: ['data'],
      port: 9925,
      compatibility: { supported: true, requires_auth: true },
    });
    expect(result.compose?.services).not.toHaveProperty('app_proxy');
    expect(result.compose?.services.web?.['x-runtipi']).toEqual({ is_main: true, internal_port: 9000 });
    const output = parse(new DockerComposeBuilder().getDockerCompose(result.compose, protectedForm, urn, '10.0.0.0/24'));
    const main = output.services[Object.keys(output.services)[0] ?? ''];
    expect(main.labels['io.orbis.umbrel']).toBe('true');
    expect(main.image).toBe(definition.services.web.image);
    expect(main.ports).toBeUndefined();
    expect(main.labels['traefik.http.routers.recipe-umbrel-local.middlewares']).toBe('runtipi');
    expect(main.labels['traefik.http.services.recipe-umbrel.loadbalancer.server.port']).toBe('9000');
    expect(main.volumes).toEqual(['${APP_DATA_DIR}/data:/app/data']);
    expect(Object.keys(output.services)[0]).toMatch(/^umbrel_[a-f0-9]{20}_web$/);
    expect(main.networks.recipe_umbrel_network.aliases).toEqual(['web', 'recipe_web_1']);
    expect(main.networks.tipi_main_network).not.toHaveProperty('aliases');
  });
  it('lists the actual access ahead of the store description', () => {
    const source = web({
      ports: ['2222:22'],
      volumes: ['${UMBREL_ROOT}/data/storage/downloads/music:/media:ro', '${UMBREL_ROOT}/data/storage/downloads/temp:/temp'],
    });
    const result = translate(
      { services: { ...source.services, app_proxy: proxied({ PROXY_AUTH_WHITELIST: '/api/*' }).services.app_proxy } },
      { ...manifest, description: 'Recipe' },
    );
    expect(result.info.description).toContain('Path without Orbis sign-in** — `/api/*`');
    expect(result.info.description).toContain('Extra port without Orbis sign-in** — `2222:22`');
    expect(result.info.description).toContain('`downloads/music` (read only)');
    expect(result.info.description).toContain('`downloads/temp` (read and write)');
    expect(result.info.description.endsWith('Recipe')).toBe(true);
  });

  it('keeps dependencies visible even with missing Compose services', () => {
    expect(reasons(translate({}, { ...manifest, dependencies: ['bitcoin', 'lightning'] }))).toEqual(
      expect.arrayContaining(['Needs the Umbrel app bitcoin.', 'Needs the Umbrel app lightning.']),
    );
  });

  it('refuses unsafe environment values, excessive input expansion and port counts', () => {
    for (const version of ['1.0\nAPP_DATA_DIR=/', '${HOME}', '"invalid']) expect(translate(definition, { ...manifest, version }).compose).toBeNull();
    const references = 'A=abcdefgh\n' + 'A="$A$A"\n'.repeat(20);
    expect(packaged({ 'exports.sh': references }).compose).toBeNull();
    expect(packaged({ 'exports.sh': `A=${'a'.repeat(4096)}` }, web({ command: '$A '.repeat(100) })).compose).toBeNull();
    expect(translate(web({ ports: ['10000-11000:10000-11000', '12000-13000:12000-13000'] })).compose).toBeNull();
    expect(translate({ services: { web: { image: 'app', ports: ['127.0.0.1:9925:80'] } } }).compose).toBeNull();
    expect(packaged({ 'dir/file.template': 'template' }, web({ volumes: ['${APP_DATA_DIR}/dir:/dir'] })).compose).toBeNull();
  });

  it('opens only the paths that the app excepts from the sign-in', () => {
    const result = translate(proxied({ PROXY_AUTH_WHITELIST: '/api/public/*, /health,/feed*' }));
    if (!result.compose) throw new Error('Expected supported Compose');
    const output = parse(new DockerComposeBuilder().getDockerCompose(result.compose, protectedForm, urn, '10.0.0.0/24'));
    const { labels } = output.services[Object.keys(output.services)[0] ?? ''];
    const open = 'traefik.http.routers.recipe-umbrel-local-public';
    expect(labels['traefik.http.routers.recipe-umbrel-local.middlewares']).toBe('runtipi');
    expect(labels[`${open}.middlewares`]).toBeUndefined();
    expect(labels[`${open}.entrypoints`]).toBe('websecure');
    const [, paths, guard = ''] =
      /^Host\(`recipe-umbrel\.\$\{LOCAL_DOMAIN\}`\) && \((.*)\) && !PathRegexp\(`\(\?i\)(.*)`\)$/.exec(labels[`${open}.rule`]) ?? [];
    expect(paths).toBe('PathPrefix(`/api/public/`) || Path(`/health`) || PathPrefix(`/feed`)');
    const ambiguous = new RegExp(guard.replaceAll('$$', '$'), 'i');
    for (const url of [
      '/api/public/../admin',
      '/api/public/..',
      '/api/public//admin',
      '/api/public/%2E%2e/admin',
      '/api/public/a\\b',
      '/api/public/a;b',
      '/api/public/a%2Fb',
    ])
      expect(ambiguous.test(url)).toBe(true);
    for (const url of ['/api/public/v1/items', '/health', '/feed.xml', '/api/public/.well-known/a..b']) expect(ambiguous.test(url)).toBe(false);
  });
  it.each(['*', '/*', '/api/`) || PathPrefix(`/', '/api/../admin', '/a?b'])(
    'refuses a sign-in exception that would open more than a path: %s',
    (value) => {
      expect(translate(proxied({ PROXY_AUTH_WHITELIST: value })).info.compatibility?.supported).toBe(false);
    },
  );
  it('ignores a redundant whitelist when the upstream gateway explicitly adds no authentication', () => {
    const result = translate({
      ...definition,
      services: {
        ...definition.services,
        app_proxy: {
          environment: { ...definition.services.app_proxy.environment, PROXY_AUTH_ADD: 'false', PROXY_AUTH_WHITELIST: '/api/public/*' },
        },
      },
    });
    expect(result.info.available).toBe(true);
    expect(result.info.compatibility?.requires_auth).toBe(false);
  });
  it.each([{}, { enableAuth: true }, { ...protectedForm, openPort: true }, { ...protectedForm, enableAuth: false }])(
    'rejects auth bypass in admission and runtime %j',
    (form) => {
      const result = translate();
      expect(() => assertUmbrelRuntimeAccess(result.info, form)).toThrow(/authentication/);
      const compose = result.compose;
      if (!compose) throw new Error('Expected supported Compose');
      expect(() => new DockerComposeBuilder().getDockerCompose(compose, form, urn, '10.0.0.0/24')).toThrow(/authenticated/);
    },
  );
  it('enforces compatibility at actual install and configuration-update admission', async () => {
    const repo = { getApps: vi.fn().mockResolvedValue([]) } as unknown as AppsRepository;
    const config = {
      getConfig: vi.fn().mockReturnValue({ architecture: 'amd64', version: '1.0.0', demoMode: false }),
    } as unknown as ConfigurationService;
    const logger = { warn: vi.fn() } as unknown as LoggerService;
    const validation = new AppValidationService(repo, config, logger);
    const protectedApp = translate(web({ environment: { ADMIN: '$APP_PASSWORD' } }), { ...manifest, deterministicPassword: true }).info;
    const field = protectedApp.form_fields[0]?.env_variable ?? '';
    for (const value of ['short', ['invalid-value'], '123456789012$HOME', 'x'.repeat(65)])
      await expect(
        validation.validateInstallSettings(urn, protectedApp, { ...protectedForm, skipEnv: false, skipPull: false, skipRun: false, [field]: value }),
      ).rejects.toThrow('12 to 64');
    const unsafe = translate(web({ privileged: true })).info;
    await expect(
      validation.validateInstallSettings(urn, translate().info, {
        ...protectedForm,
        skipEnv: false,
        skipPull: false,
        skipRun: false,
        umbrelRevision: 'stale',
      }),
    ).rejects.toThrow('changed in the store');
    await expect(
      validation.validateInstallSettings(urn, unsafe, { openPort: false, skipEnv: false, skipPull: false, skipRun: false }),
    ).rejects.toThrow(/privileged/);
    await expect(
      validation.validateUpdateConfigSettings(
        urn,
        translate().info,
        { openPort: true, enableAuth: false, skipEnv: false, skipPull: false, skipRun: false },
        1,
      ),
    ).rejects.toThrow(/authentication/);
    await expect(
      validation.validateInstallSettings(urn, translate().info, { ...protectedForm, skipEnv: false, skipPull: false, skipRun: false }),
    ).resolves.toBeUndefined();
  });
  it('honors explicit upstream gateway auth opt-out', () => {
    const result = translate({
      ...definition,
      services: { ...definition.services, app_proxy: { environment: { ...definition.services.app_proxy.environment, PROXY_AUTH_ADD: 'false' } } },
    });
    expect(result.info.compatibility?.requires_auth).toBe(false);
    expect(() => assertUmbrelRuntimeAccess(result.info, { openPort: true })).not.toThrow();
  });
  it.each([
    { privileged: true },
    { network_mode: 'host' },
    { volumes: ['/var/run/docker.sock:/var/run/docker.sock'] },
    { volumes: ['${APP_DATA_DIR}/data/../../outside:/data'] },
    { volumes: ['${UMBREL_ROOT}/data/storage:/data'] },
    { volumes: [{ type: 'bind', source: '/etc', target: '/data' }] },
    { ports: ['8080:9000'] },
    { devices: ['/dev/dri:/dev/dri'] },
    { cap_add: ['SYS_ADMIN'] },
    { build: '.' },
    { env_file: ['.env'] },
    { environment: { ENDPOINT: '$APP_BITCOIN_NODE_IP' } },
    { environment: ['INHERITED_SECRET'] },
    { depends_on: ['other-app'] },
    { extends: { file: '../other.yml', service: 'web' } },
    { labels: { 'traefik.enable': true } },
  ])('keeps unsafe/platform-dependent options discoverable and uninstallable %j', (fields) => {
    const result = translate(web(fields));
    expect(result.info.available).toBe(false);
    expect(result.info.compatibility?.supported).toBe(false);
    expect(result.info.compatibility?.reasons.length).toBeGreaterThan(0);
    expect(result.compose).toBeNull();
    expect(() => assertUmbrelRuntimeAccess(result.info, protectedForm)).toThrow();
  });
  it.each([
    { dependencies: ['bitcoin'] },
    { permissions: ['CAMERA'] },
    { folderAccess: [{ id: 'files', mounts: [{ service: 'web', targetPath: '/media' }] }] },
    { torOnly: true },
    { manifestVersion: 3 },
    { nativeTlsHostnameSuffixes: ['local'] },
    { storage: { dataRoot: 'outside' } },
    { disabled: true },
    { deterministicPassword: true },
    { newPlatformFeature: true },
  ])('rejects untranslated platform contracts %j', (fields) => {
    expect(translate(definition, { ...manifest, ...fields }).info.compatibility?.supported).toBe(false);
  });
  it.each([
    { manifestVersion: 1.1 },
    { manifestVersion: '1.2' },
    { manifestVersion: 2, storage: { dataRoot: 'data' }, environment: [{ name: 'TZ' }], widgets: [], backupIgnore: ['cache'] },
    { permissions: ['GPU'] },
    { implements: ['bitcoin'] },
    { developer: 3301 },
    { folderAccess: [{ id: 'files', mounts: [{ service: 'web', targetPath: '/app/data' }] }] },
  ])('accepts newer packages that ask for nothing Orbis lacks %j', (fields) => {
    expect(reasons(translate(definition, { ...manifest, ...fields }))).toEqual([]);
  });
  it('names every reason at once', () => {
    const result = translate(web({ privileged: true, devices: ['/dev/dri'], network_mode: 'host' }), { ...manifest, dependencies: ['bitcoin'] });
    expect(reasons(result)).toEqual([
      'Needs full control of the server (privileged container).',
      'Needs direct access to a device of the server.',
      'Needs the network of the server or of another container.',
      'Needs the Umbrel app bitcoin.',
    ]);
    expect(result.info.available).toBe(false);
  });
  it('publishes extra ports but never the web page past the sign-in or a port of the server', () => {
    const extra = translate(web({ ports: ['2222:22', '127.0.0.1:7000:7000', '6881-6882:6881-6882/udp'] }));
    expect(extra.compose?.services.web?.ports).toEqual(['2222:22', '127.0.0.1:7000:7000', '6881-6882:6881-6882/udp']);
    expect(reasons(translate(web({ ports: ['9925:9000'] })))).toEqual(['Opens its web page past the sign-in.']);
    expect(reasons(translate(web({ ports: ['9000-9999:9000-9999'] })))).toEqual(['Opens its web page past the sign-in.']);
    expect(reasons(translate(web({ ports: ['443:8443'] })))).toEqual(['Needs port 443, which the server uses itself.']);
    for (const value of ['9000', '0.0.0.0:1:1', '10-12:10-11', '3000-9000:3000-9000', '${PORT}:1', '70000:1'])
      expect(reasons(translate(web({ ports: [value] })))).toHaveLength(1);
  });
  it('opens an app without its own gateway at the port it publishes', () => {
    const direct = { services: { web: { ...definition.services.web, ports: ['9925:8080', '5353:53/udp'] } } };
    const result = translate(direct);
    expect(result.compose?.services.web).toMatchObject({ 'x-runtipi': { is_main: true, internal_port: 8080 }, ports: ['5353:53/udp'] });
    expect(result.info.compatibility?.requires_auth).toBe(false);
    expect(reasons(translate({ services: { web: definition.services.web } }))).toEqual(['Has no web address that Orbis can open.']);
  });
  it('requires a secure address where the app does', () => {
    const result = translate(proxied({ PROXY_AUTH_ADD: 'false' }), { ...manifest, requiresHttps: true });
    const compose = result.compose;
    if (!compose) throw new Error('Expected supported Compose');
    expect(result.info.compatibility).toMatchObject({ requires_auth: false, requires_https: true });
    for (const form of [{ openPort: true, exposedLocal: true }, {}]) {
      expect(() => assertUmbrelRuntimeAccess(result.info, form)).toThrow(/secure connection/);
      expect(() => new DockerComposeBuilder().getDockerCompose(compose, form, urn, '10.0.0.0/24')).toThrow(/secure/);
    }
    expect(() => assertUmbrelRuntimeAccess(result.info, { exposedLocal: true })).not.toThrow();

    const { services } = proxied({ PROXY_AUTH_ADD: 'false' });
    const open = (...ports: string[]) =>
      translate({ services: { ...services, web: { ...services.web, ports } } }, { ...manifest, requiresHttps: true });
    expect(open('9925:9000', '9926:9000', '9927:9000/udp', '9928:9001').compose?.services.web?.ports).toEqual(['9927:9000/udp', '9928:9001']);
    expect(reasons(open('9000-9001:9000-9001'))).toEqual(['Opens its web page without a secure connection.']);
  });
  it('follows the address that Orbis gives the app', () => {
    const value = (text: string) => translate(web({ environment: { VALUE: text } })).compose?.services.web?.environment;
    expect(value('http://${DEVICE_DOMAIN_NAME}:9925/login')).toEqual({ VALUE: '${APP_PROTOCOL}://${APP_DOMAIN}/login' });
    expect(value('http://$DEVICE_DOMAIN_NAME:9925,http://umbrel.local:9925')).toEqual({ VALUE: '${APP_PROTOCOL}://${APP_DOMAIN}' });
    expect(value('${DEVICE_DOMAIN_NAME}:${APP_PROXY_PORT}')).toEqual({ VALUE: '${APP_DOMAIN}' });
    expect(value('${DEVICE_DOMAIN_NAME}')).toEqual({ VALUE: '${APP_HOST}' });
    for (const text of ['http://${DEVICE_DOMAIN_NAME}:3000', 'http://${DEVICE_DOMAIN_NAME}', 'files.${DEVICE_DOMAIN_NAME}'])
      expect(reasons(translate(web({ environment: { VALUE: text } })))).toEqual(['Opens a second web address that Orbis cannot route.']);
  });
  it('shares only the downloads folder', () => {
    const result = translate(web({ volumes: ['${UMBREL_ROOT}/data/storage/downloads/music:/music:ro'] }));
    expect(result.compose?.services.web?.volumes).toEqual(['${ROOT_FOLDER_HOST}/media/downloads/music:/music:ro']);
    for (const source of ['downloads/../../..', 'photos', 'downloads-private', 'downloads/$NAME'])
      expect(translate(web({ volumes: [`\${UMBREL_ROOT}/data/storage/${source}:/music`] })).info.available).toBe(false);
  });
  it.each([
    [{ security_opt: ['no-new-privileges:true'], cap_add: ['NET_BIND_SERVICE'], cpu_shares: 512, ulimits: { nofile: 1024 } }, true],
    [{ logging: { driver: 'json-file' }, stop_signal: 'SIGINT', deploy: { resources: { limits: { memory: '1G' } } } }, true],
    [{ extra_hosts: ['host.docker.internal:host-gateway'], privileged: false }, false],
    [{ security_opt: ['seccomp:unconfined'] }, false],
    [{ cap_add: ['NET_ADMIN'] }, false],
    [{ deploy: { resources: { reservations: { devices: [{ driver: 'nvidia' }] } } } }, false],
    [{ extra_hosts: ['umbrel:10.21.0.1'] }, false],
    [{ networks: { default: { ipv4_address: '10.21.21.5' } } }, false],
    [{ restart: 'no' }, true],
    [{ environment: { NODE: 'bitcoin_bitcoind_1' } }, false],
    [{ environment: { PROXY: '10.21.0.0/16' } }, false],
  ])('separates harmless container options from risky ones %j', (fields, supported) => {
    expect(translate(web(fields)).info.available).toBe(supported);
  });
  it('lets Docker start an app again after a reboot, but never a helper that did its work', () => {
    const base = { image: definition.services.web.image };
    const result = translate({
      services: {
        ...definition.services,
        web: { ...definition.services.web, restart: 'on-failure', depends_on: { setup: { condition: 'service_completed_successfully' }, db: {} } },
        db: { ...base, restart: 'on-failure' },
        setup: { ...base, restart: 'on-failure:5' },
      },
    });
    if (!result.compose) throw new Error('Expected supported Compose');
    const output = parse(new DockerComposeBuilder().getDockerCompose(result.compose, protectedForm, urn, '10.0.0.0/24'));
    const names = Object.keys(result.compose.services);
    const restart = Object.keys(output.services).map((name, index) => [names[index], output.services[name].restart]);
    expect(Object.fromEntries(restart)).toEqual({ web: 'unless-stopped', db: 'unless-stopped', setup: 'on-failure:5' });
    const lost = { ...definition.services, migrate: { ...base, restart: 'no' } };
    expect(reasons(translate({ services: lost }))).toEqual(['Starts a helper without saying what it is for.']);
  });
  it.each([
    [
      ['CMD', 'wget', 'http://localhost:3000/health'],
      ['CMD', 'wget', 'http://127.0.0.1:3000/health'],
    ],
    [
      ['CMD-SHELL', 'curl -fsS "http://$$(hostname -i):2288/api/health"'],
      ['CMD-SHELL', 'curl -fsS "http://127.0.0.1:2288/api/health"'],
    ],
    ['curl https://localhost/ || pg_isready -h localhost', 'curl https://127.0.0.1/ || pg_isready -h localhost'],
  ])('asks an app over IPv4 whether it is ready: %j', (test, asked) => {
    const { compose } = translate(web({ healthcheck: { test, interval: '30s' } }));
    expect(compose?.services.web?.healthcheck).toEqual({ test: asked, interval: '30s' });
  });
  it('gives ArchiveBox its non-root data owner without overriding a package user', () => {
    const image = 'archivebox/archivebox:0.9.77@sha256:f63170551ec48d7aa087c71e2d093156dbf4b4ed8680e2f97f22483e3bc71e55';
    expect(translate(web({ image })).compose?.services.web?.user).toBe('911:911');
    expect(translate(web({ image, user: '1000' })).compose?.services.web?.user).toBe('1000');
  });
  it('gives a wallet binding only its first IP one reachable address and no shared aliases', () => {
    const entrypoint = ['/bin/sh', '-c', 'exec ./bisonw --webaddr $(hostname -I|cut -d\\  -f1 ):5758'];
    const { compose } = translate(web({ entrypoint }));
    if (!compose) throw new Error('Expected supported Compose');
    const output = parse(new DockerComposeBuilder().getDockerCompose(compose, protectedForm, urn, '10.0.0.0/24'));
    const main = output.services[Object.keys(output.services)[0] as string];
    expect(main.networks).toEqual({ tipi_main_network: { gw_priority: 1 } });
    expect(main.labels['io.orbis.umbrel']).toBe('true');
  });
  it('makes an in-memory mount explicit even when the image declares its own volume there', () => {
    const { compose } = translate(web({ tmpfs: ['/data'] }));
    expect(compose?.services.web?.volumes).toEqual(['${APP_DATA_DIR}/data:/app/data', { type: 'tmpfs', target: '/data' }]);
    expect(compose?.services.web).not.toHaveProperty('tmpfs');
    expect(translate(web({ tmpfs: ['/data:size=4096'] })).compose?.services.web?.tmpfs).toEqual(['/data:size=4096']);
  });
  it('checks guacd before the startup deadline and keeps explicit checks', () => {
    const image = 'guacamole/guacd:1.6.0@sha256:8974eaa9ba32f713daf311e7cc8cd7e4cdfba1edea39eed75524e78ef4b08f4f';
    expect(translate(web({ image })).compose?.services.web?.healthcheck).toEqual({ interval: '10s' });
    const healthcheck = { test: ['CMD', 'true'] };
    expect(translate(web({ image, healthcheck })).compose?.services.web?.healthcheck).toEqual(healthcheck);
  });
  it('waits for MariaDB to accept TCP connections instead of its temporary setup socket', () => {
    const test = ['CMD-SHELL', 'mysqladmin ping -h localhost -u $$MYSQL_USER --password=$$MYSQL_PASSWORD'];
    const { compose } = translate({ services: { ...web({ depends_on: ['db'] }).services, db: { image: 'mariadb:10.11.8', healthcheck: { test } } } });
    expect(compose?.services.db?.healthcheck).toEqual({ test: ['CMD-SHELL', test[1]?.replace('localhost', '127.0.0.1')] });
    expect(compose?.services.web?.depends_on).toEqual({ db: { condition: 'service_healthy' } });
  });
  it('refuses an image that is not public, but not the next one of the app', () => {
    const image = 'ghcr.io/sikkalabs/sikka:0.2.0@sha256:9472a9f214e812685bb8a6b829755bbbdb196fe8beccaad19f0d2116590af417';
    expect(reasons(translate(web({ image })))).toEqual(['Its image is not public, so it cannot be downloaded.']);
    expect(reasons(translate(web({ image: image.replace('0.2.0', '0.2.1') })))).toEqual([]);
  });
  it('keeps the extra names of a container on the network of the app only', () => {
    const result = translate(web({ container_name: 'recipe-web', networks: { default: { aliases: ['recipes'] } } }));
    if (!result.compose) throw new Error('Expected supported Compose');
    const output = parse(new DockerComposeBuilder().getDockerCompose(result.compose, protectedForm, urn, '10.0.0.0/24'));
    const main = output.services[Object.keys(output.services)[0] ?? ''];
    expect(main.networks.recipe_umbrel_network.aliases).toEqual(['web', 'recipe_web_1', 'recipe-web', 'recipes']);
    expect(main).not.toHaveProperty('container_name');
  });
  it('reads the constants and secrets of an exports script without running it', () => {
    const script = [
      '# Secrets',
      'app_entropy_identifier="app-recipe-seed"',
      'export APP_RECIPE_DB="recipes"',
      'export APP_RECIPE_KEY=$(derive_entropy "${app_entropy_identifier}-key" | head -c32)',
      'export APP_RECIPE_URL="postgres://user:${APP_RECIPE_KEY}@db/${APP_RECIPE_DB}"',
    ].join('\n');
    const source = web({ environment: { URL: '${APP_RECIPE_URL}', KEY: '$APP_RECIPE_KEY', MODE: '${APP_MODE:-light}' } });
    const result = packaged({ 'exports.sh': script }, source);
    expect(reasons(result)).toEqual([]);
    const [field] = result.info.form_fields;
    expect(result.info.form_fields).toHaveLength(1);
    expect(field).toMatchObject({ type: 'random', min: 32, encoding: 'hex' });
    const secret = `\${${field?.env_variable}}`;
    expect(result.compose?.services.web?.environment).toEqual({ URL: `postgres://user:${secret}@db/recipes`, KEY: secret, MODE: 'light' });
  });
  it('keeps a secret when a package renames its variable', () => {
    const fields = (name: string, identifier: string) =>
      packaged({ 'exports.sh': `export ${name}=$(derive_entropy "${identifier}")` }, web({ environment: { KEY: `\${${name}}` } })).info.form_fields;
    const [first] = fields('APP_RECIPE_DB_PASS', 'app-recipe-seed-db');
    expect(fields('APP_RECIPE_POSTGRES_PASSWORD', 'app-recipe-seed-db')[0]).toEqual(first);
    expect(fields('APP_RECIPE_DB_PASS', 'app-recipe-seed-other')[0]?.env_variable).not.toBe(first?.env_variable);
    const direct = translate(web({ environment: { KEY: '${APP_PASSWORD}' } })).info.form_fields;
    expect(fields('APP_RECIPE_ADMIN', 'app-recipe-seed-APP_PASSWORD')).toEqual(direct);
  });
  it.each([
    'export KEY=$(derive_entropy key | head -c 8)',
    'export KEY=$(cat /etc/shadow)',
    'export KEY=`id`',
    'export KEY="$(derive_entropy a | sha256sum)"',
    'if true; then export KEY=1; fi',
    'export KEY=a; curl example.com',
    'export KEY="${UMBREL_ROOT}/x"',
    'export A=$(derive_entropy "one" | head -c 16)\nexport B=$(derive_entropy "one" | head -c 32)',
    'export KEY=$(derive_entropy "app-recipe-seed-APP_PASSWORD" | head -c 32)',
  ])('refuses an exports script it does not fully understand: %s', (script) => {
    expect(reasons(packaged({ 'exports.sh': script }))).toEqual(['Reads server details with an Umbrel script that Orbis does not run.']);
  });
  it('accepts a hook only if it prepares folders that the app mounts', () => {
    const hook = (body: string) => reasons(packaged({ 'hooks/pre-start': `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n` }));
    expect(
      hook('DIR="$(readlink -f $(dirname "${BASH_SOURCE[0]}")/..)/data"\n[ ! -d "${DIR}" ] && mkdir -p "${DIR}" && chown -R 1000:1000 "${DIR}"'),
    ).toEqual([]);
    for (const body of [
      'mkdir -p "${APP_DATA_DIR}/other"',
      'chown 1000:1000 "${APP_DATA_DIR}/data/../../.."',
      'rm -rf "${APP_DATA_DIR}/data"',
      'mkdir -p "${APP_DATA_DIR}/data" ; id',
    ])
      expect(hook(body)).toEqual(['Runs Umbrel setup scripts that Orbis does not run.']);
  });
  it('seeds packaged files below the data of the app', () => {
    const mounts = web({ volumes: ['${APP_DATA_DIR}/nginx.conf:/etc/nginx.conf:ro', '${APP_DATA_DIR}/cache:/cache'] });
    const result = packaged({ 'nginx.conf': 'server {}' }, mounts);
    expect(result.files).toEqual(['nginx.conf']);
    expect(result.compose?.services.web?.volumes).toEqual([
      '${APP_DATA_DIR}/data/umbrel-files/nginx.conf:/etc/nginx.conf:ro',
      '${APP_DATA_DIR}/data/umbrel-files/cache:/cache',
    ]);
    // A later version that brings the first file of a folder must find what the app already saved there.
    const later = packaged({ 'nginx.conf': 'server {}', 'cache/first': 'x' }, mounts);
    expect(later.compose?.services.web?.volumes).toEqual(result.compose?.services.web?.volumes);
    expect(later.files).toEqual(['cache/first', 'nginx.conf']);
    expect(packaged({ 'nginx.conf': 'changed' }, mounts).info.catalog_revision).not.toBe(result.info.catalog_revision);
    expect(reasons(packaged({ 'nginx.conf.template': '' }, mounts))).toEqual(['Reads a settings file that Umbrel builds from a template.']);
    for (const name of ['', '/', '/app.env', '/docker-compose.yml', '/hooks', '/./app.env'])
      expect(translate(web({ volumes: [`\${APP_DATA_DIR}${name}:/x`] })).info.available).toBe(false);
  });
  it('lets the user choose a password that Umbrel would have shown', () => {
    const source = web({ environment: { ADMIN: '${APP_PASSWORD}' } });
    const shown = translate(source, { ...manifest, deterministicPassword: true, defaultUsername: 'admin' });
    expect(shown.info.form_fields).toEqual([
      expect.objectContaining({ type: 'password', required: true, min: 12, hint: 'You sign in to the app as admin with this password.' }),
    ]);
    expect(translate(source).info.form_fields[0]?.type).toBe('random');
    expect(translate(definition, { ...manifest, defaultUsername: 'root', defaultPassword: 'letmein' }).info.description).toContain(
      '**First sign-in:** user `root`, password `letmein`',
    );
  });
  it('rewrites internal aliases, preserves escaped variables and generates isolated secrets', () => {
    const source = web({
      environment: { DATABASE_URL: 'http://recipe_database_1:5432', PASSWORD: '${APP_PASSWORD}', SEED: '$APP_SEED' },
      command: ['sh', '-c', 'echo $$HOME'],
      depends_on: ['database'],
    });
    const result = translate({ ...source, services: { ...source.services, database: { image: 'postgres:17' } } });
    const [password, seed] = result.info.form_fields;
    expect(result.compose?.services.web?.environment).toEqual({
      DATABASE_URL: 'http://database:5432',
      PASSWORD: `\${${password?.env_variable}}`,
      SEED: `\${${seed?.env_variable}}`,
    });
    expect(result.compose?.services.web?.command).toEqual(['sh', '-c', 'echo $$HOME']);
    expect(result.info.form_fields.map((field) => [field.env_variable, field.type])).toEqual([
      [expect.stringMatching(/^UMBREL_[A-F0-9]{20}_APP_PASSWORD$/), 'random'],
      [expect.stringMatching(/^UMBREL_[A-F0-9]{20}_APP_SEED$/), 'random'],
    ]);
    const other = translateUmbrelApp({
      manifest: stringify(manifest),
      compose: stringify({ ...source, services: { ...source.services, database: { image: 'postgres:17' } } }),
      urn: 'recipe:other' as AppUrn,
      revision: 'assets',
    });
    expect(other.info.form_fields[0]?.env_variable).not.toBe(password?.env_variable);
    expect([...result.info.form_fields, ...other.info.form_fields].map((field) => [field.min, field.encoding])).toEqual([
      [64, 'hex'],
      [64, 'hex'],
      [64, 'hex'],
      [64, 'hex'],
    ]);
  });
  it('isolates aliases and renames service dependencies for multiple imported stores', () => {
    const source = web({ depends_on: { database: { condition: 'service_started' } } });
    const result = translate({ ...source, services: { ...source.services, database: { image: 'postgres:17' } } });
    if (!result.compose) throw new Error('Expected supported Compose');
    const builder = new DockerComposeBuilder();
    const first = parse(builder.getDockerCompose(result.compose, protectedForm, urn, '10.1.0.0/24'));
    const second = parse(builder.getDockerCompose(result.compose, protectedForm, 'recipe:other' as AppUrn, '10.2.0.0/24'));
    const keys = Object.keys(first.services);
    expect(keys.some((key) => Object.hasOwn(second.services, key))).toBe(false);
    const main = first.services[keys.find((key) => key.endsWith('_web')) ?? ''];
    const database = keys.find((key) => key.endsWith('_database')) ?? '';
    expect(main.depends_on).toEqual({ [database]: { condition: 'service_started' } });
    expect(main.networks.recipe_umbrel_network.aliases).toEqual(['web', 'recipe_web_1']);
    expect(main.networks.tipi_main_network).not.toHaveProperty('aliases');
    expect(first.services[database].networks).not.toHaveProperty('tipi_main_network');
  });
  it('retains revisions and advances the existing counter on package changes', () => {
    const first = translate();
    const same = translateUmbrelApp({ manifest: stringify(manifest), compose: stringify(definition), urn, revision: 'assets', previous: first.info });
    const changed = translateUmbrelApp({
      manifest: stringify(manifest),
      compose: stringify(definition),
      urn,
      revision: 'changed assets',
      previous: first.info,
    });
    expect(same.info.tipi_version).toBe(1);
    expect(changed.info.tipi_version).toBe(2);
  });
  it('rejects alias amplification, duplicate keys, identity mismatches and prototype keys', () => {
    expect(() => parseUmbrelYaml('a: &a [value]\nb: [*a, *a]')).toThrow();
    expect(() => parseUmbrelYaml('a: 1\na: 2')).toThrow();
    expect(() => parseUmbrelYaml('constructor: value')).toThrow();
    expect(() => translate(definition, { ...manifest, id: '../other' })).toThrow();
  });
});
function managers() {
  const directories = { appDataDir: path.join(DATA_DIR, 'app-data'), appDir: path.join(DATA_DIR, 'app'), dataDir: DATA_DIR };
  const logger = { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() } as unknown as LoggerService;
  const configuration = {
    get: vi.fn().mockReturnValue(directories),
    getConfig: vi.fn().mockReturnValue({ directories }),
  } as unknown as ConfigurationService;
  const filesystem = new FilesystemService(logger);
  const store = new AppStoreFilesManager(configuration, filesystem, logger, { slug: 'umbrel', url: 'https://example.com/catalog.git' } as AppStore);
  return { store, installed: new AppFilesManager(configuration, filesystem, logger), repository: path.join(DATA_DIR, 'repos', 'umbrel', 'recipe') };
}
async function write(file: string, content: string) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, content);
}
async function packageFiles(directory: string) {
  await write(path.join(directory, 'umbrel-app.yml'), stringify(manifest));
  await write(path.join(directory, 'docker-compose.yml'), stringify(definition));
  await write(path.join(directory, 'data', 'initial.txt'), 'first-run scaffold');
}
describe('Umbrel catalog integration', () => {
  beforeEach(() => fs.promises.rm(DATA_DIR, { recursive: true, force: true }));

  it('reserves only the size of a small package file plus the growth check', async () => {
    const { repository } = managers();
    const file = path.join(repository, 'data', 'initial.txt');
    const bytes = 'first-run scaffold';
    await write(file, bytes);
    const alloc = vi.spyOn(Buffer, 'alloc');
    try {
      expect((await readUmbrelFile(file, 4 * 1024 * 1024)).toString()).toBe(bytes);
      expect(alloc).toHaveBeenCalledWith(Buffer.byteLength(bytes) + 1);
      expect(alloc).not.toHaveBeenCalledWith(4 * 1024 * 1024 + 1);
    } finally {
      alloc.mockRestore();
    }
  });

  it('rejects a package file that changes size during capture', async () => {
    const { repository } = managers();
    const file = path.join(repository, 'data', 'initial.txt');
    await write(file, 'a');
    const open = fs.promises.open.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementationOnce(async (...readArgs) => {
        await write(file, 'became larger');
        return read(...readArgs);
      });
      return handle;
    });
    try {
      await expect(readUmbrelFile(file, 1024)).rejects.toThrow('changed during capture');
    } finally {
      spy.mockRestore();
    }
  });

  it('reads identical catalogue metadata and hashes without retaining the install payload', async () => {
    const { store, repository } = managers();
    const details = 'The full catalogue description.';
    await packageFiles(repository);
    await write(path.join(repository, 'umbrel-app.yml'), stringify({ ...manifest, description: details }));
    for (let index = 0; index < 64; index++) {
      await write(path.join(repository, 'data', `fixture-${index}.txt`), 'a'.repeat(64));
    }
    const captured = await loadUmbrelPackage(repository, urn);
    const alloc = vi.spyOn(Buffer, 'alloc');
    try {
      const metadata = await loadUmbrelPackage(repository, urn, undefined, false, { retainAssets: false });
      expect(alloc.mock.calls.filter(([size]) => size === 65)).toHaveLength(64);
      expect(alloc).not.toHaveBeenCalledWith(4 * 1024 * 1024 + 1);
      expect(captured.assets.size).toBe(65);
      expect(metadata.assets.size).toBe(0);
      expect(metadata.info).toEqual(captured.info);
      expect(metadata.compose).toEqual(captured.compose);
    } finally {
      alloc.mockRestore();
    }
    expect((await store.getAppInfoFromAppStore(urn))?.description).toBe(details);
    expect(await store.getAppInfoFromAppStore(urn, { includeDescription: false })).toEqual({ ...captured.info, description: '' });
  });

  it('reuses a large ordered catalogue without reopening every manifest on the next scan', async () => {
    const { store, repository } = managers();
    const root = path.dirname(repository);
    await write(path.join(root, '.git', 'HEAD'), 'a'.repeat(40));
    for (let index = 0; index < 270; index++) {
      const id = `recipe-${index}`;
      await write(path.join(root, id, 'umbrel-app.yml'), stringify({ ...manifest, id }));
      await write(path.join(root, id, 'docker-compose.yml'), stringify(proxied({ APP_HOST: `${id}_web_1` })));
    }
    const urns = await store.getAvailableAppUrns();
    expect(urns).toHaveLength(270);
    const scan = async () => {
      for (const app of urns) expect((await store.getAppInfoFromAppStore(app, { includeDescription: false }))?.available).toBe(true);
    };
    await scan();
    const open = vi.spyOn(fs.promises, 'open');
    try {
      await scan();
      expect(open.mock.calls.filter(([file]) => String(file).endsWith('umbrel-app.yml'))).toHaveLength(0);
    } finally {
      open.mockRestore();
    }
  }, 20_000);

  it('reuses verified bytes for a catalogue preview and still captures fresh assets for installs and changed revisions', async () => {
    const { store, installed, repository } = managers();
    await packageFiles(repository);
    const dir = path.dirname(repository);
    const asset = path.join(repository, 'data', 'initial.txt');
    const bytes = 'a'.repeat(2 * 1024 * 1024);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: dir, stdio: 'ignore' });
    await write(asset, bytes);
    git('init', '-b', 'main');
    git('add', path.basename(repository));
    git('commit', '-m', 'Add verified catalogue package');

    const open = vi.spyOn(fs.promises, 'open');
    const assetReads = () => open.mock.calls.filter(([file]) => file === asset).length;
    try {
      const preview = await store.getAppInfoFromAppStore(urn, { includeDescription: false });
      expect(preview?.available).toBe(true);
      expect(assetReads()).toBe(1);
      expect(await store.getAppInfoFromAppStore(urn, { includeDescription: false })).toEqual(preview);
      expect(assetReads()).toBe(1);

      await write(path.join(dir, 'README.md'), 'New repository revision');
      git('add', 'README.md');
      git('commit', '-m', 'Update catalogue checkout');
      const readsAfterCommit = assetReads();
      expect(await store.getAppInfoFromAppStore(urn, { includeDescription: false })).toEqual(preview);
      expect(assetReads()).toBe(readsAfterCommit + 1);

      await store.copyAppFromRepoToInstalled(urn);
      expect(assetReads()).toBe(readsAfterCommit + 2);
      const installedPath = path.join(installed.getAppPaths(urn).appInstalledDir, 'data', 'initial.txt');
      expect(await fs.promises.readFile(installedPath, 'utf8')).toBe(bytes);
      await store.getAppUpdateInfo(urn);
      const warmReads = assetReads();
      const replacement = path.join(repository, 'new-data.txt');
      await write(replacement, 'b'.repeat(bytes.length));
      await fs.promises.rename(replacement, asset);
      expect((await store.getAppUpdateInfo(urn)).latestVersion).toBe(2);
      expect(assetReads()).toBe(warmReads + 1);
      expect(await fs.promises.readFile(installedPath, 'utf8')).toBe(bytes);
    } finally {
      open.mockRestore();
    }
  });

  it('confirms only the displayed access and package, including changes after queuing', async () => {
    const { store, repository, installed } = managers();
    await packageFiles(repository);
    await store.copyAppFromRepoToInstalled(urn);
    const staged = path.join(DATA_DIR, 'stage');
    const source = web({ ports: ['5000:5000'], volumes: ['${UMBREL_ROOT}/data/storage/downloads:/media:ro'] });
    const file = path.join(repository, 'docker-compose.yml');
    await write(file, stringify(source));
    const review = (await store.getSourceDockerComposeYaml(urn)).accessReview;
    expect(review?.items).toEqual([
      'Shared files — downloads (read only). App backups do not include these files.',
      'Extra port without Orbis sign-in — 5000:5000',
    ]);
    expect(review?.confirmation).toMatch(/^[a-f0-9]{64}$/);
    const accept = () => store.stageAppUpdate(urn, staged, undefined, review?.confirmation);
    await write(file, stringify(web({ ports: ['5001:5001'] })));
    await expect(accept()).rejects.toThrow('review the update');
    await write(file, stringify(source));
    await write(path.join(repository, 'data/initial.txt'), 'new package with the same version');
    await expect(accept()).rejects.toThrow('review the update');
    await write(path.join(repository, 'data/initial.txt'), 'first-run scaffold');
    const current = path.join(installed.getAppPaths(urn).appInstalledDir, 'docker-compose.yml');
    const before = await fs.promises.readFile(current, 'utf8');
    await write(current, stringify(translate(web({ ports: ['5000:5000'] })).compose));
    await expect(accept()).rejects.toThrow('review the update');
    await write(current, before);
    await accept();
    expect((await installed.getInstalledAppInfo(urn, staged))?.catalog_revision).toBe((await store.getAppInfoFromAppStore(urn))?.catalog_revision);
  });

  it('keeps the reviewed revision and the Umbrel checks through a store refresh', async () => {
    const { store, installed, repository } = managers();
    await packageFiles(repository);
    const info = await store.getAppInfoFromAppStore(urn);
    expect(info?.catalog_revision).toBeTruthy();
    await write(path.join(repository, 'config.json'), JSON.stringify({ ...info, catalog_format: 'orbis' }));
    await store.copyAppFromRepoToInstalled(urn, info?.catalog_revision);
    expect((await installed.getInstalledAppInfo(urn))?.catalog_format).toBe('umbrel');
    const staged = path.join(DATA_DIR, 'stage');
    await write(path.join(repository, 'docker-compose.yml'), stringify(web({ ports: ['5000:5000'] })));
    await expect(store.stageAppUpdate(urn, staged, info?.catalog_revision)).rejects.toThrow('changed in the store');
    await expect(store.copyAppFromRepoToInstalled(urn, info?.catalog_revision)).rejects.toThrow('changed in the store');
    for (const changed of [
      web({ ports: ['5000:5000'] }),
      web({ volumes: ['${UMBREL_ROOT}/data/storage/downloads:/media'] }),
      proxied({ PROXY_AUTH_WHITELIST: '/api/*' }),
    ]) {
      await write(path.join(repository, 'docker-compose.yml'), stringify(changed));
      await expect(store.stageAppUpdate(urn, staged)).rejects.toThrow('new access');
    }
    await write(path.join(repository, 'docker-compose.yml'), stringify(web({ privileged: true })));
    await expect(store.stageAppUpdate(urn, staged)).rejects.toThrow('privileged');
    await fs.promises.mkdir(path.join(repository, '../apps'));
    await fs.promises.rename(repository, path.join(repository, '../apps/recipe'));
    await expect(store.stageAppUpdate(urn, staged)).rejects.toThrow('different package format');
    expect(fs.existsSync(staged)).toBe(false);
    expect((await installed.getInstalledAppInfo(urn))?.catalog_revision).toBe(info?.catalog_revision);
  });

  it('detects root catalogs and installs Orbis config/Compose/data while preserving source and revisions', async () => {
    const { store, installed, repository } = managers();
    await packageFiles(repository);
    await write(path.join(repository, 'data/db/.gitkeep'), '');
    await write(path.join(DATA_DIR, 'repos', 'umbrel', 'README.md'), 'catalog');
    expect(await store.getAvailableAppUrns()).toEqual([urn]);
    expect((await store.getAppInfoFromAppStore(urn))?.available).toBe(true);
    await store.copyAppFromRepoToInstalled(urn);
    expect((await installed.getInstalledAppInfo(urn))?.catalog_format).toBe('umbrel');
    expect(await fs.promises.readdir(path.join(installed.getAppPaths(urn).appInstalledDir, 'data/db'))).toEqual([]);
    const runtime = await installed.getSourceDockerComposeYaml(urn);
    expect(runtime.content?.services.web?.image).toBe(definition.services.web.image);
    expect(runtime.content?.services).not.toHaveProperty('app_proxy');
    expect(await fs.promises.readFile(path.join(repository, 'docker-compose.yml'), 'utf8')).toBe(stringify(definition));
    expect(await fs.promises.readFile(path.join(installed.getAppPaths(urn).appInstalledDir, 'data', 'initial.txt'), 'utf8')).toBe(
      'first-run scaffold',
    );
    expect((await store.getAppUpdateInfo(urn)).latestVersion).toBe(1);
    await write(path.join(repository, 'data', 'initial.txt'), 'changed scaffold');
    expect((await store.getAppUpdateInfo(urn)).latestVersion).toBe(2);
    await write(path.join(repository, 'umbrel-app.yml'), stringify({ ...manifest, disabled: true }));
    expect((await store.getAppUpdateInfo(urn)).latestVersion).toBe(0);
  });
  it('leaves the data alone while an update is staged, then adds only what is missing and can take it back', async () => {
    const { store, installed, repository } = managers();
    const { appDataDir } = store.getAppPaths(urn);
    await packageFiles(repository);
    const volumes = ['${APP_DATA_DIR}/a.conf:/a:ro', '${APP_DATA_DIR}/conf/b.conf:/b:ro', '${UMBREL_ROOT}/data/storage/downloads/music:/music'];
    await write(path.join(repository, 'docker-compose.yml'), stringify(web({ volumes })));
    await write(path.join(repository, 'a.conf'), 'new a');
    await write(path.join(repository, 'conf', 'b.conf'), 'new b');
    const files = path.join(appDataDir, 'data', 'umbrel-files');
    await write(path.join(files, 'a.conf'), 'edited by the user');
    await fs.promises.mkdir(path.join(DATA_DIR, 'media'), { recursive: true });
    const music = path.join(DATA_DIR, 'media', 'downloads', 'music');

    const staged = path.join(DATA_DIR, 'update');
    await store.stageAppUpdate(urn, staged);
    expect(await fs.promises.readdir(files)).toEqual(['a.conf']);
    expect(fs.existsSync(music)).toBe(false);

    const undo = await installed.prepareAppData(urn, staged);
    expect(await fs.promises.readFile(path.join(files, 'a.conf'), 'utf8')).toBe('edited by the user');
    expect(await fs.promises.readFile(path.join(files, 'conf', 'b.conf'), 'utf8')).toBe('new b');
    expect((await fs.promises.stat(music)).mode & 0o777).toBe(0o777);
    await undo();
    expect(await fs.promises.readdir(files)).toEqual(['a.conf']);

    const outside = path.join(DATA_DIR, 'outside');
    await fs.promises.mkdir(outside);
    await fs.promises.symlink(outside, path.join(files, 'conf'));
    await expect(installed.prepareAppData(urn, staged)).rejects.toThrow('is not a normal folder');
    expect(await fs.promises.readdir(outside)).toEqual([]);
  });
  it.each(['exports.sh', 'hooks/pre-install'])('refuses hooks without deleting installed state: %s', async (hook) => {
    const { store, installed, repository } = managers();
    await packageFiles(repository);
    await store.copyAppFromRepoToInstalled(urn);
    const configPath = path.join(installed.getAppPaths(urn).appInstalledDir, 'config.json');
    const prior = await fs.promises.readFile(configPath, 'utf8');
    await write(path.join(repository, hook), 'exit 1');
    expect((await store.getAppInfoFromAppStore(urn))?.compatibility?.supported).toBe(false);
    await expect(store.copyAppFromRepoToInstalled(urn)).rejects.toThrow(/Umbrel (?:setup )?scripts? that Orbis does not run/);
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe(prior);
  });
  it('blocks symlinked definitions and data files instead of reading host contents', async () => {
    const { store, repository } = managers();
    await packageFiles(repository);
    await fs.promises.symlink(path.join(DATA_DIR, '.env'), path.join(repository, 'data', 'secret'));
    expect((await store.getAppInfoFromAppStore(urn))?.compatibility?.supported).toBe(false);
    await expect(store.copyAppFromRepoToInstalled(urn)).rejects.toThrow('Its files contain links');
    await fs.promises.unlink(path.join(repository, 'umbrel-app.yml'));
    await fs.promises.symlink(path.join(DATA_DIR, '.env'), path.join(repository, 'umbrel-app.yml'));
    expect(await store.getAppInfoFromAppStore(urn)).toBeUndefined();
  });

  it('captures all package bytes under the shared repository writer gate', async () => {
    const { store, repository } = managers();
    await packageFiles(repository);
    let releaseRead: () => void = () => undefined;
    const resume = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let enteredRead: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      enteredRead = resolve;
    });
    const open = fs.promises.open.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (String(args[0]) === path.join(repository, 'docker-compose.yml')) {
        enteredRead();
        await resume;
      }
      return open(...args);
    });
    const reading = store.getAppInfoFromAppStore(urn);
    await entered;
    let writerEntered = false;
    const writing = withAppRepositoryCustody(path.resolve(DATA_DIR, 'repos', 'umbrel'), async () => {
      writerEntered = true;
      await write(path.join(repository, 'docker-compose.yml'), stringify(web({ privileged: true })));
    });
    await Promise.resolve();
    expect(writerEntered).toBe(false);
    releaseRead();
    expect((await reading)?.compatibility?.supported).toBe(true);
    await writing;
    spy.mockRestore();
    expect((await store.getAppInfoFromAppStore(urn))?.compatibility?.supported).toBe(false);
  });
  it('preserves the existing native catalog', async () => {
    const { store } = managers();
    const native = path.join(DATA_DIR, 'repos', 'umbrel', 'apps', 'native');
    await write(
      path.join(native, 'config.json'),
      JSON.stringify({
        id: 'native',
        available: true,
        name: 'Native',
        tipi_version: 42,
        short_desc: 'Existing app',
        author: 'Team',
        source: 'https://example.com',
      }),
    );
    expect(await store.getAvailableAppUrns()).toEqual(['native:umbrel']);
    expect((await store.getAppInfoFromAppStore('native:umbrel' as AppUrn))?.tipi_version).toBe(42);
  });
});
