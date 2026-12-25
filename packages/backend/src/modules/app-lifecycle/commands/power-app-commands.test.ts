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
