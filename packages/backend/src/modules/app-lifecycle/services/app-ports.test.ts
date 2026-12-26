import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AppInfo } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import { AppPorts } from './app-ports';
import { appFormSchema } from '../dto/app-lifecycle.dto';
import { DockerComposeBuilder } from '../../docker/builders/compose.builder';
import * as effective from '../../docker/app-volume-invocation';
import * as ports from '../../docker/published-ports';

const urn = 'demo:store' as AppUrn;
const info = { name: 'Demo', port: 8080, form_fields: [{ env_variable: 'API_PORT' }] } as AppInfo;
const local = { port: 8080, address: '127.0.0.1', protocol: 'tcp', program: 'nginx' };
function service(app?: { port: number }, fields = {}) {
  const files = {
    getSourceDockerComposeYaml: async () => ({
      path: '/test/compose.yml',
      content: { services: { web: { image: 'demo', ...fields } }, 'x-runtipi': { schema_version: 2 } },
    }),
    getUserComposeFile: async () => undefined,
    getUserEnv: async () => undefined,
    getAppPaths: () => ({ appInstalledDir: '/installed', appDataDir: '/demo' }),
    getInstalledAppInfo: async () => info,
    getAppInfoFromAppStore: async () => info,
  };
  const dependencies = [
    files,
    { renderAppEnv: async () => '' },
    { get: () => '' },
    { getAppByUrn: async () => app, getApps: async () => [] },
    files,
    {},
  ];
  return new AppPorts(...(dependencies as unknown as ConstructorParameters<typeof AppPorts>));
}
beforeEach(() => {
  vi.stubEnv('ORBIS_HOST_SOCKET', '/unavailable');
  vi.spyOn(DockerComposeBuilder, 'forApp').mockResolvedValue({
    getDockerCompose: (_source: unknown, form: Record<string, number>) =>
      JSON.stringify({ services: { web: { ports: [`${form.port}:80`, ...(form.API_PORT ? [`${form.API_PORT}:9000`] : [])] } } }),
  } as unknown as DockerComposeBuilder);
  vi.spyOn(effective, 'readEffectiveAppCompose').mockImplementation(async (args) => JSON.parse(await readFile(String(args.at(-1)), 'utf8')));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  ports.claims.clear();
});
it('does not reserve a preview and remembers both requested ports across installs', async () => {
  vi.spyOn(ports, 'listeners').mockResolvedValue({ listeners: [local, { ...local, port: 9000 }], addresses: [] });
  const form = appFormSchema.assert({ port: 8080, API_PORT: 9000 });
  const check = service();
  expect((await check.preview(urn, form)).changes).toEqual({ port: 8081, API_PORT: 9001 });
  expect(ports.claims.size).toBe(0);
  const other = appFormSchema.assert({ port: 8080 });
  await Promise.all([check.choose(urn, info, form, 'install', 'one'), check.choose('second:store' as AppUrn, info, other, 'install', 'two')]);
  expect(form).toMatchObject({ port: 8081, API_PORT: 9001 });
  expect(ports.releasePorts('one')).toHaveLength(2);
  expect(ports.claims.has('two')).toBe(true);
  expect(other.port).toBe(8082);
});
it('keeps a typed port in the form and explains who uses it', async () => {
  vi.spyOn(ports, 'listeners').mockResolvedValue({ listeners: [local], addresses: [] });
  const result = await service({ port: 8081 }).preview(urn, { port: 8080 });
  expect(result.error).toBe('Port 8080 is used by nginx. Try port 8081.');
});
it('continues without a reservation when the host is unavailable', async () => {
  const sample = vi.spyOn(ports, 'listeners').mockResolvedValue(undefined);
  expect(await service().preview(urn, { port: 8080 })).toMatchObject({ unknown: true });
  expect(sample).toHaveBeenCalledTimes(2);
  const form = appFormSchema.assert({ port: 8080 });
  await service().choose(urn, info, form, 'install', 'one');
  expect(form.port).toBe(8080);
  expect(ports.claims.size).toBe(0);
});
it('rechecks a restarting service before changing anything', async () => {
  const listen = vi
    .spyOn(ports, 'listeners')
    .mockResolvedValueOnce({ listeners: [local], addresses: [] })
    .mockResolvedValue({ listeners: [], addresses: [] });
  const form = appFormSchema.assert({ port: 8080 });
  await service({ port: 8080 }).choose(urn, info, form, 'start', 'start');
  expect(listen).toHaveBeenCalledTimes(2);
  expect(form.port).toBe(8080);
});

it.each(['install', 'update'] as const)('skips a separate port plan for a proxy-only %s', async (action) => {
  const listen = vi.spyOn(ports, 'listeners').mockResolvedValue({ listeners: [], addresses: [] });
  await service().choose(urn, info, appFormSchema.assert({ openPort: false }), action, 'one');
  expect(listen).not.toHaveBeenCalled();
  expect(effective.readEffectiveAppCompose).not.toHaveBeenCalled();
  for (const fields of [{ ports: ['8000:80'] }, { network_mode: 'host' }, { extends: { service: 'another' } }]) {
    await service(undefined, fields).choose(urn, info, appFormSchema.assert({ openPort: false }), action, 'one');
  }
  expect(listen).toHaveBeenCalledTimes(3);
  expect(effective.readEffectiveAppCompose).toHaveBeenCalledTimes(3);
});
