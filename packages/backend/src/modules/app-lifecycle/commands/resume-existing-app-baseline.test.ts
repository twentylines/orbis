import { expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { AppInfo } from '@runtipi/common/schemas';
import { appUpdateSettings } from '../../apps/app-update-settings';
import * as storage from '../../docker/app-existing-storage';
import { appFormSchema } from '../dto/app-lifecycle.dto';
import { resumeExistingAppBaseline } from './resume-existing-app-baseline';

it('keeps the exact staged settings when a port changed between the update request and its baseline', async () => {
  const info = fromPartial<AppInfo>({ port: 8080, form_fields: [{ env_variable: 'API_PORT' }] });
  const form = { API_PORT: 9000 };
  const saved = appUpdateSettings(info, form, appFormSchema.assert({ port: 8081, API_PORT: 9001 }));
  const appUrn = 'demo:store' as const;
  const binding = { appUrn, requestInputSha256: saved.sourceSha256, originalContainers: [], appId: 2, appCreatedAt: 3, version: 1 };
  const recordContext = vi.fn();
  const services = {
    getAppByUrn: async () => ({ id: 2, createdAt: 3, version: 1, status: 'updating' }),
    getAppPaths: () => ({}),
    getInstalledAppInfo: async () => info,
    getAppMigrationIds: async () => [],
    validateUpdateConfigSettings: vi.fn(),
  };
  vi.spyOn(storage.ExistingAppBaseline, 'reopen').mockResolvedValue(fromPartial({ close: vi.fn() }));
  vi.spyOn(storage, 'verifyExistingAppBaseline').mockResolvedValue(fromPartial({}));
  try {
    await resumeExistingAppBaseline(
      fromPartial({
        appUrn,
        form,
        docker: {},
        moduleRef: { get: () => services },
        stage: {
          read: async () => ({ phase: 'target-ready', existingBaseline: { binding }, updateSettings: saved }),
          confirmExistingBaseline: vi.fn(),
          readTarget: async () => ({}),
          recordContext,
        },
      }),
    );
    expect(recordContext.mock.calls[0]?.[0].settings).toBe(saved);
    expect(services.validateUpdateConfigSettings.mock.calls[0]?.[2]).toMatchObject({ port: 8081, API_PORT: 9001 });
  } finally {
    vi.restoreAllMocks();
  }
});
