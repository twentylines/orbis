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
  return { repository, filesystem, service: new UserConfigService(files, repository, mock<AppsService>(), filesystem) };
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
