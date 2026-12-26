import { createMockApp, createMockAppInfo } from '@/tests/helpers/app-mocks';
import { expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppsController } from '../apps.controller';
import type { AppsService } from '../apps.service';
import { MyAppsDto } from '../dto/app.dto';

const entry = () => ({
  app: createMockApp({ config: { key: 'kept' } }),
  info: createMockAppInfo({ categories: ['utilities'], form_fields: [{ label: 'Port', type: 'number', env_variable: 'PORT', required: false }] }),
  metadata: { latestVersion: 2, latestDockerVersion: '2.0', localSubdomain: 'demo' },
});

it('keeps installed responses equivalent to parsing, including nested defaults and the order of apps', async () => {
  const service = mock<AppsService>();
  const controller = new AppsController(service);
  const second = entry();
  const installed = [entry(), second];
  service.getInstalledInventory.mockResolvedValue({ installed, omitted: 0 });
  expect(await controller.getInstalledApps('desktop')).toStrictEqual(MyAppsDto.parse({ installed }));
  for (const field of second.info.form_fields) Reflect.deleteProperty(field, 'required');
  service.getInstalledInventory.mockResolvedValue({ installed, omitted: 2 });
  const result = await controller.getInstalledApps();
  expect(result).toStrictEqual(MyAppsDto.parse({ installed, omitted: 2 }));
  expect(result.installed[1]?.info.form_fields[0]?.required).toBe(false);
});

it('still reports a malformed installed response and returns the original data', async () => {
  const service = mock<AppsService>();
  const malformed = entry();
  malformed.info.id = 'invalid:id';
  const installed = [malformed];
  service.getInstalledInventory.mockResolvedValue({ installed, omitted: 0 });
  const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    expect(await new AppsController(service).getInstalledApps('desktop')).toStrictEqual({ installed });
    expect(report).toHaveBeenCalledWith(expect.stringContaining('id'));
  } finally {
    report.mockRestore();
  }
});
