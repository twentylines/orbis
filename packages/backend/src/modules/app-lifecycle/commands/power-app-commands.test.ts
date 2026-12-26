import { appFormSchema } from '../dto/app-lifecycle.dto';
import { claims, PortBusy } from '../../docker/published-ports';
import type Dockerode from 'dockerode';
import type { ModuleRef } from '@nestjs/core';
import type { AppUrn } from '@runtipi/common/types';
import { afterEach, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import { mock } from 'vitest-mock-extended';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { DockerService } from '@/modules/docker/docker.service';
import { createMockAppInfo } from '@/tests/helpers/app-mocks';
import { StartAppCommand } from './power-app-commands';

afterEach(() => vi.restoreAllMocks());

it.each([
  ['service_completed_successfully', 'A helper of this app did not finish its work in time, so the app was not started.'],
  ['service_started', undefined],
])('limits how long a start may wait only when the app has a helper: %s', async (condition, message) => {
  const files = mock<AppFilesManager>();
  const docker = mock<DockerService>();
  const limit = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
  files.getInstalledAppInfo.mockResolvedValue(createMockAppInfo({ catalog_format: 'umbrel' }));
  files.getSourceDockerComposeYaml.mockResolvedValue({
    path: '',
    content: fromPartial({ 'x-orbis-umbrel': {}, services: { web: { depends_on: { setup: { condition } } }, setup: {} } }),
  });
  docker.composeApp.mockImplementation(async (_urn, _command, options) => {
    if (!options?.signal) return { success: true, stdout: '', stderr: '' };
    limit.abort();
    throw new Error('Compose was stopped.');
  });
  const providers = new Map<unknown, unknown>([
    [AppFilesManager, files],
    [DockerService, docker],
    [AppHelpers, mock<AppHelpers>()],
    [LoggerService, mock<LoggerService>()],
    [ConfigurationService, { get: () => ({ eventsTimeout: 5 }) }],
  ]);
  class Start extends StartAppCommand {
    protected override ensureAppDir = async () => undefined;
  }
  const start = new Start(fromPartial<ModuleRef>({ get: (token: unknown) => providers.get(token) }), fromPartial({}));
  const result = await start.execute('demo:store' as AppUrn, {});
  if (message) expect(timeout).toHaveBeenCalledWith(240_000);
  expect(result).toMatchObject(message ? { success: false, message } : { success: true });
});

afterEach(() => vi.unstubAllEnvs());
it.each([true, false])('releases a direct start reservation after one late collision and saves only on success (%s)', async (success) => {
  vi.stubEnv('ORBIS_HOST_SOCKET', '/unavailable');
  const urn = 'demo:store' as AppUrn;
  const values = appFormSchema.assert({ port: 8080 });
  const busy = new PortBusy('Port 8081 is used by nginx.');
  const composeApp = vi.fn().mockRejectedValueOnce(busy);
  if (success) composeApp.mockResolvedValue(undefined);
  else composeApp.mockRejectedValue(busy);
  const updateSettingsIfCurrent = vi.fn();
  const portChanges = vi.fn().mockResolvedValue(undefined);
  const providers = {
    getInstalledAppInfo: async () => ({}),
    getAppByUrn: async () => ({ port: 8080 }),
    generateEnvFile: vi.fn(),
    info: vi.fn(),
    composeApp,
    updateSettingsIfCurrent,
    portChanges,
    choose: (_urn: string, _info: unknown, form: typeof values) => {
      if (form.port !== 8080) return;
      form.port = 8081;
      claims.set('request', { urn, ports: [], notices: [{ from: 8080, to: 8081 }] });
      return 8081;
    },
  };
  class DirectStart extends StartAppCommand {
    protected override async ensureAppDir() {}
  }
  const start = new DirectStart(
    { get: () => providers } as unknown as ModuleRef,
    { listContainers: async () => [] } as unknown as Dockerode,
    'request',
  );
  expect(await start.execute(urn, values)).toMatchObject({ success });
  expect(composeApp).toHaveBeenCalledTimes(2);
  expect(claims.has('request')).toBe(false);
  expect(values.port).toBe(8080);
  expect(updateSettingsIfCurrent).toHaveBeenCalledTimes(Number(success));
  expect(portChanges).toHaveBeenCalledTimes(Number(success));
  if (success) expect(updateSettingsIfCurrent.mock.calls[0]?.[1]).toMatchObject({ port: 8081 });
});
