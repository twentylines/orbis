import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable } from '@nestjs/common';
import { nativeGit } from './native-git';
import { withAppRepositoryCustody, withAppRepositoryWriter } from './app-store-lock';

@Injectable()
export class ReposHelpers {
  constructor(
    private readonly logger: LoggerService,
    private readonly configuration: ConfigurationService,
    private readonly filesystem: FilesystemService,
  ) {}

  private repoPath(id: string) {
    const { dataDir } = this.configuration.get('directories');
    return path.resolve(dataDir, 'repos', id);
  }

  /**
   * Given a repo url, return a hash of it to be used as a folder name
   *
   * @param {string} repoUrl
   */
  public getRepoHash(repoUrl: string) {
    const hash = crypto.createHash('sha256');
    hash.update(repoUrl);
    return hash.digest('hex');
  }

  /**
   * Extracts the base URL and branch from a repository URL.
   * @param repoUrl The repository URL.
   * @returns An array containing the base URL and branch, or just the base URL if no branch is found.
   */
  private getRepoBaseUrlAndBranch(repoUrl: string) {
    const treeIndex = repoUrl.indexOf('/tree/');

    if (treeIndex !== -1) {
      const baseUrl = repoUrl.substring(0, treeIndex);
      const branch = repoUrl.substring(treeIndex + '/tree/'.length);
      return [baseUrl, branch];
    }

    return [repoUrl, undefined];
  }

  /**
   * Error handler for repo operations
   * @param {unknown} err
   */
  private handleRepoError(err: unknown) {
    if (err instanceof Error) {
      if (err.name === 'AbortError') {
        this.logger.info('The download of the app catalogue ends because Orbis stops. It starts again with Orbis.');
        return { success: false, message: err.message };
      }
      // Git explains itself in its last line. The command and our own call stack say nothing about why.
      const reason = (err as Error & { stderr?: string }).stderr?.trim().split('\n').at(-1);
      this.logger.error(reason ? `The app catalogue could not be downloaded: ${reason}` : err);
      return { success: false, message: err.message };
    }

    return { success: false, message: `An error occurred: ${String(err)}` };
  }

  /**
   * Ensure directory exists and has correct permissions
   * @param {string} dirPath
   */
  private async ensureDirectoryWithPermissions(dirPath: string): Promise<void> {
    if (!(await this.filesystem.pathExists(dirPath))) {
      await fs.promises.mkdir(dirPath, { recursive: true });
    }

    await fs.promises.chmod(dirPath, 0o755);
  }

  /**
   * Given a repo url, clone it to the repos folder if it doesn't exist
   *
   * @param {string} url
   */
  public async cloneRepo(url: string, id: string) {
    return withAppRepositoryWriter(this.repoPath(id), () => this.cloneRepoUnlocked(url, id));
  }

  private async cloneRepoUnlocked(url: string, id: string) {
    let stagingPath: string | undefined;
    try {
      const { dataDir } = this.configuration.get('directories');
      const repoPath = path.join(dataDir, 'repos', id);

      if (await this.filesystem.pathExists(repoPath)) {
        await nativeGit.resolveRef(repoPath, 'HEAD');
        await this.ensureDirectoryWithPermissions(path.dirname(repoPath));
        this.logger.debug(`Repo ${url} already exists`);
        return { success: true, message: '' };
      }

      const [repoUrl, branch] = this.getRepoBaseUrlAndBranch(url);

      if (!repoUrl) {
        this.logger.error(`Invalid repo URL: ${url}`);
        return { success: false, message: `Invalid repo URL: ${url}` };
      }

      this.logger.debug(`Cloning repo ${repoUrl}${branch ? ` on branch ${branch}` : ''} to ${repoPath}`);

      await this.ensureDirectoryWithPermissions(path.dirname(repoPath));
      const clonePath = await fs.promises.mkdtemp(path.join(path.dirname(repoPath), `.${id}-clone-`));
      stagingPath = clonePath;
      await nativeGit.clone({ dir: clonePath, url: repoUrl, ref: branch || undefined });

      await withAppRepositoryCustody(path.resolve(repoPath), () => fs.promises.rename(clonePath, repoPath));
      stagingPath = undefined;

      this.logger.info(`Cloned repo ${repoUrl} to ${repoPath}`);
      return { success: true, message: '' };
    } catch (err) {
      return this.handleRepoError(err);
    } finally {
      if (stagingPath) await fs.promises.rm(stagingPath, { recursive: true, force: true });
    }
  }

  /**
   * Given a repo url, pull it to the repos folder if it exists
   *
   * @param {string} repoUrl
   */
  public async pullRepo(repoUrl: string, slug: string) {
    return withAppRepositoryWriter(this.repoPath(slug), () => this.pullRepoUnlocked(repoUrl, slug));
  }

  private async pullRepoUnlocked(repoUrl: string, slug: string) {
    try {
      const cloned = await this.cloneRepoUnlocked(repoUrl, slug);
      if (!cloned.success) return cloned;

      const [remoteUrl] = this.getRepoBaseUrlAndBranch(repoUrl);

      const { dataDir } = this.configuration.get('directories');
      const repoPath = path.join(dataDir, 'repos', slug);

      if (!(await this.filesystem.pathExists(repoPath))) {
        this.logger.info(`Repo ${repoUrl} does not exist`);
        return { success: false, message: `Repo ${repoUrl} does not exist` };
      }

      this.logger.debug(`Pulling repo ${repoUrl} to ${repoPath}`);

      const currentBranch = await nativeGit.currentBranch(repoPath);
      if (!currentBranch) {
        return { success: false, message: `No current branch found for repo ${slug}` };
      }
      const previousSha = await nativeGit.resolveRef(repoPath, 'HEAD');
      const remoteBranchRef = `origin/${currentBranch}`;

      await nativeGit.fetch({ dir: repoPath, url: remoteUrl ?? repoUrl, ref: currentBranch });
      const targetSha = await nativeGit.resolveRef(repoPath, remoteBranchRef);
      this.logger.debug('Target SHA:', targetSha);
      await withAppRepositoryCustody(path.resolve(repoPath), async () => {
        const activeBranch = await nativeGit.currentBranch(repoPath);
        const activeSha = await nativeGit.resolveRef(repoPath, 'HEAD');
        if (activeBranch !== currentBranch || activeSha !== previousSha) throw new Error('The retained app catalogue changed during fetch.');
        try {
          await nativeGit.resetBranch({ dir: repoPath, branch: currentBranch, sha: targetSha });
        } catch (error) {
          await nativeGit.resetBranch({ dir: repoPath, branch: currentBranch, sha: previousSha });
          throw error;
        }
      });

      this.logger.debug(`Pulled repo ${repoUrl} to ${repoPath}`);
      return { success: true, message: '' };
    } catch (error) {
      return this.handleRepoError(error);
    }
  }

  /**
   * Given a repo id, delete it from the repos folder
   */
  public async deleteRepo(id: string) {
    const repository = this.repoPath(id);
    return withAppRepositoryWriter(repository, () => withAppRepositoryCustody(repository, () => this.deleteRepoUnlocked(id)));
  }

  private async deleteRepoUnlocked(id: string) {
    try {
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
        return { success: false, message: 'Invalid repository ID' };
      }
      const { dataDir } = this.configuration.get('directories');
      const repoPath = path.join(dataDir, 'repos', id);

      this.logger.info(`Deleting repo ${id} from ${repoPath}`);
      const removed = await this.filesystem.removeDirectory(repoPath);
      if (!removed) return { success: false, message: `Could not remove repo ${id}` };

      this.logger.info(`Deleted repo ${id} from ${repoPath}`);
      return { success: true, message: '' };
    } catch (err) {
      return this.handleRepoError(err);
    }
  }
}
