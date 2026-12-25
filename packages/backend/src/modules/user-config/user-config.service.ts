import { withAppChange } from '@/common/app-changes';
import { KeyedQueue } from '@/common/keyed-queue';
import { requireRevision, revisionOf } from '@/common/revision';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import { AppsRepository } from '../apps/apps.repository';
import { TranslatableError } from '@/common/error/translatable-error';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { AppFilesManager } from '../apps/app-files-manager';
import { AppsService } from '../apps/apps.service';
import { UpdateUserConfigDto } from './dto/user-config.dto';

const plain = (text: string | null | undefined) => (text ?? '').replace(/\r?\n$/, '');
const sameText = (saved: string | null | undefined, next: string) => plain(saved) === plain(next);
const revision = (compose: string | null | undefined, env: string | null | undefined) => revisionOf([plain(compose), plain(env)]);

@Injectable()
export class UserConfigService {
  private readonly writes = new KeyedQueue<AppUrn>();

  constructor(
    private readonly appFilesManager: AppFilesManager,
    private readonly appsRepository: AppsRepository,
    private readonly appsService: AppsService,
    private readonly filesystem: FilesystemService,
  ) {}

  async getUserConfig(appUrn: AppUrn) {
    const app = await this.appsService.getApp(appUrn);
    const userComposeFile = await this.appFilesManager.getUserComposeFile(appUrn);
    const userEnvFile = await this.appFilesManager.getUserEnv(appUrn);
    const sourceCompose = await this.appFilesManager.getGeneratedDockerComposeYaml(appUrn);

    return {
      dockerCompose: userComposeFile.content || null,
      appEnv: userEnvFile.content || null,
      sourceCompose: sourceCompose.content,
      isEnabled: app.app?.userConfigEnabled ?? true,
      revision: revision(userComposeFile.content, userEnvFile.content),
    };
  }

  updateUserConfig(appUrn: AppUrn, updateUserConfigDto: UpdateUserConfigDto, loaded?: string) {
    return withAppChange(appUrn, () => this.writes.run(appUrn, () => this.writeUserConfig(appUrn, updateUserConfigDto, loaded)));
  }

  private async writeUserConfig(appUrn: AppUrn, updateUserConfigDto: UpdateUserConfigDto, loaded?: string) {
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (!app) throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    const userComposeFile = await this.appFilesManager.getUserComposeFile(appUrn);
    const userEnvFile = await this.appFilesManager.getUserEnv(appUrn);
    const composeChanged = !sameText(userComposeFile.content, updateUserConfigDto.dockerCompose);
    const envChanged = !sameText(userEnvFile.content, updateUserConfigDto.appEnv);
    if (!composeChanged && !envChanged) return;
    requireRevision(loaded, revision(userComposeFile.content, userEnvFile.content));

    // Recorded first: a write that fails halfway can still change what the next start uses.
    if (app.userConfigEnabled) await this.appsRepository.updateAppById(app.id, { pendingRestart: true });

    if (composeChanged && !(await this.filesystem.writePrivateTextFile(userComposeFile.path, updateUserConfigDto.dockerCompose)))
      throw new Error('The user Compose file could not be saved.');

    if (envChanged && !(await this.filesystem.writePrivateTextFile(userEnvFile.path, updateUserConfigDto.appEnv)))
      throw new Error('The app environment file could not be saved.');
  }

  async enableUserConfig(appUrn: AppUrn): Promise<void> {
    const app = await this.appsRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    await this.appsRepository.updateAppById(app.id, {
      userConfigEnabled: true,
    });
  }

  async disableUserConfig(appUrn: AppUrn) {
    const app = await this.appsRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    await this.appsRepository.updateAppById(app.id, {
      userConfigEnabled: false,
    });
  }
}
