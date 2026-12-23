import type { AppUrn } from '@runtipi/common/types';
import { mock } from 'vitest-mock-extended';
import { beforeAll, describe, expect, it } from 'vitest';
import { UserConfigController } from '../user-config.controller';
import { UserConfigService } from '../user-config.service';
import { fromPartial } from '@total-typescript/shoehorn';

describe('UserConfigController Security', () => {
  let userConfigController: UserConfigController;
  let userConfigService = mock<UserConfigService>();

  beforeAll(async () => {
    userConfigService = mock<UserConfigService>();
    userConfigController = new UserConfigController(userConfigService);
  });

  it.each([
    ['path traversal in the app name', '../../etc/passwd:store'],
    ['path traversal in the store id', 'app:../../../etc'],
    ['path traversal above the app name', '../../../etc/passwd:store'],
    ['path traversal above the store id', 'app:../../../etc/passwd'],
    ['a parent directory as app name', '..:app'],
    ['a parent directory as store id', 'app:..'],
    ['an absolute app name', '/etc/passwd:app'],
    ['an absolute store id', 'app:/etc/passwd'],
    ['special characters', 'app.name:store'],
    ['a command separator', 'app:store;rm'],
    ['a command with arguments', 'app:store;rm -rf /'],
    ['a pipe', 'app:store|cat /etc/passwd'],
    ['a command substitution', 'app:store$(whoami)'],
    ['backticks', 'app:store`whoami`'],
    ['a chained command', 'app:store&&ls'],
    ['spaces', 'app name:store'],
    ['a null byte in the app name', 'app\x00:store'],
    ['a null byte in the store id', 'app:store\x00'],
    ['a newline in the app name', 'app\n:store'],
    ['a newline in the store id', 'app:store\n'],
  ])('refuses a URN with %s', async (_name, urn) => {
    await expect(userConfigController.getUserConfig(urn as AppUrn)).rejects.toThrow();
  });

  it.each(['test-app:my-store', 'test-app-name:my-store-id', 'test_app_name:my_store_id'] as const)('accepts %s', async (urn) => {
    userConfigService.getUserConfig.mockResolvedValue(
      fromPartial({ dockerCompose: 'version: "3.9"', appEnv: 'KEY=value', sourceCompose: 'version: "3.9"', isEnabled: true }),
    );
    expect((await userConfigController.getUserConfig(urn)).dockerCompose).toBe('version: "3.9"');
  });
});
