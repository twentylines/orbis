import { createAppUrn } from '@/common/helpers/app-helpers';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { AppsService } from '@/modules/apps/apps.service';
import { fromPartial } from '@total-typescript/shoehorn';
import { expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { UserConfigService } from '../user-config.service';

const urn = createAppUrn('demo', 'store');

function fixture(userConfigEnabled = true) {
  const files = mock<AppFilesManager>();
  const repository = mock<AppsRepository>();
  const filesystem = mock<FilesystemService>();
  files.getUserComposeFile.mockResolvedValue({ path: '/compose', content: 'services: {}\n' });
  files.getUserEnv.mockResolvedValue({ path: '/env', content: 'A=1\n' });
  repository.getAppByUrn.mockResolvedValue(fromPartial({ id: 7, userConfigEnabled }));
  filesystem.writePrivateTextFile.mockResolvedValue(true);
  files.getGeneratedDockerComposeYaml.mockResolvedValue({ path: '/generated', content: '' });
  const apps = mock<AppsService>();
  apps.getApp.mockResolvedValue(fromPartial({ app: { userConfigEnabled } }));
  return { files, repository, filesystem, service: new UserConfigService(files, repository, apps, filesystem) };
}

it('leaves unchanged files and the app alone', async () => {
  const f = fixture();
  await f.service.updateUserConfig(urn, { dockerCompose: 'services: {}', appEnv: 'A=1' });
  expect(f.filesystem.writePrivateTextFile).not.toHaveBeenCalled();
  expect(f.repository.updateAppById).not.toHaveBeenCalled();
});

it('asks for a restart before it writes the changed file', async () => {
  const f = fixture();
  f.filesystem.writePrivateTextFile.mockImplementation(async () => {
    expect(f.repository.updateAppById).toHaveBeenCalledWith(7, { pendingRestart: true });
    return false;
  });
  await expect(f.service.updateUserConfig(urn, { dockerCompose: 'services: {}', appEnv: 'A=2' })).rejects.toThrow('could not be saved');
  expect(f.filesystem.writePrivateTextFile.mock.calls).toEqual([['/env', 'A=2']]);
});

it('saves without a restart while the changes are switched off', async () => {
  const f = fixture(false);
  await f.service.updateUserConfig(urn, { dockerCompose: 'services: { a: {} }', appEnv: 'A=1' });
  expect(f.filesystem.writePrivateTextFile).toHaveBeenCalledOnce();
  expect(f.repository.updateAppById).not.toHaveBeenCalled();
});

it('keeps what was saved after the editor was opened', async () => {
  const f = fixture();
  let compose = 'services: {}\n';
  f.files.getUserComposeFile.mockImplementation(async () => ({ path: '/compose', content: compose }));
  f.filesystem.writePrivateTextFile.mockImplementation(async (_path, text) => {
    compose = String(text);
    return true;
  });
  const { revision } = await f.service.getUserConfig(urn);
  const save = (dockerCompose: string, loaded?: string) => f.service.updateUserConfig(urn, { dockerCompose, appEnv: 'A=1' }, loaded);
  const saves = await Promise.allSettled([save('services: { a: {} }', revision), save('services: { b: {} }', `"${revision}"`)]);
  expect(saves.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
  expect((saves[1] as PromiseRejectedResult).reason.getStatus()).toBe(412);
  expect(compose).toBe('services: { a: {} }');
  await save('services: { b: {} }');
  expect(compose).toBe('services: { b: {} }');
});
