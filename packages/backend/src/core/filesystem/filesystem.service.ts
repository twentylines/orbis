import { absent, isMissing } from '@/common/read-private-file';
import fs from 'node:fs';
import yaml from 'yaml';
import { EOL } from 'node:os';
import path from 'node:path';
import { APP_DATA_DIR, APP_DIR, DATA_DIR } from '@/common/constants';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable } from '@nestjs/common';
import { type } from 'arktype';

@Injectable()
export class FilesystemService {
  constructor(private readonly logger: LoggerService) {}

  public getSafeFilePath(filePath: string): string {
    // Define allowed directories as absolute paths
    const allowedDirs = [
      path.resolve(APP_DIR),
      path.resolve(APP_DATA_DIR),
      path.resolve(DATA_DIR),
      path.resolve('/host/proc/'),
      path.resolve('/tmp/'),
    ];

    // Resolve and normalize the file path to an absolute path
    const resolvedPath = path.resolve(filePath);

    for (const dir of allowedDirs) {
      if (path.relative(dir, resolvedPath).startsWith('..')) {
        continue; // If relative path starts with '..', it's outside the allowed dir
      }

      return resolvedPath;
    }

    this.logger.error(`File path "${filePath}" is not allowed. Resolved: "${resolvedPath}"`);
    throw new Error('File path is not allowed');
  }

  private async readParsed<T extends object>(
    filePath: string,
    parse: (content: string) => unknown,
    schema: ((data: unknown) => T | type.errors) | undefined,
    failure: string,
  ): Promise<T | null> {
    try {
      const content = parse(await fs.promises.readFile(this.getSafeFilePath(filePath), 'utf8'));
      if (!schema) return content as T;
      const validated = schema(content);
      if (!(validated instanceof type.errors)) return validated;
      this.logger.debug(`File ${filePath} validation error:`, validated.summary);
    } catch (error) {
      this.logger.debug(`${failure} ${filePath}:`, error);
    }
    return null;
  }

  readJsonFile<T extends object>(filePath: string, schema?: (data: unknown) => T | type.errors) {
    return this.readParsed(filePath, JSON.parse, schema, 'Error reading file');
  }

  readYamlFile<T extends object>(filePath: string, schema?: (data: unknown) => T | type.errors) {
    return this.readParsed(filePath, (content) => yaml.parse(content), schema, 'Error reading YAML file');
  }

  private async attempt(operation: () => Promise<unknown>, failure: string): Promise<boolean> {
    try {
      await operation();
      return true;
    } catch (error) {
      this.logger.error(`${failure}:`, error);
      return false;
    }
  }

  async readTextFile(filePath: string): Promise<string | null> {
    try {
      return await fs.promises.readFile(this.getSafeFilePath(filePath), 'utf8');
    } catch (error) {
      this.logger.debug(`Error reading file ${filePath}:`, error);
      return null;
    }
  }

  async readBinaryFile(filePath: string): Promise<Buffer | null> {
    try {
      return await fs.promises.readFile(this.getSafeFilePath(filePath));
    } catch (error) {
      this.logger.debug(`Error reading file ${filePath}:`, error);
      return null;
    }
  }

  async writeJsonFile<T>(filePath: string, data: T): Promise<boolean> {
    return this.attempt(
      () => fs.promises.writeFile(this.getSafeFilePath(filePath), `${JSON.stringify(data, null, 2)}${EOL}`, 'utf8'),
      `Error writing file ${filePath}`,
    );
  }

  async writeTextFile(filePath: string, content: string, mode?: number): Promise<boolean> {
    return this.attempt(async () => {
      await fs.promises.mkdir(this.getSafeFilePath(path.dirname(filePath)), { recursive: true });
      await fs.promises.writeFile(this.getSafeFilePath(filePath), `${content}${EOL}`, { encoding: 'utf8', mode });
    }, `Error writing file ${filePath}`);
  }

  async writePrivateTextFile(filePath: string, content: string): Promise<boolean> {
    let handle: fs.promises.FileHandle | undefined;
    let parent: fs.promises.FileHandle | undefined;
    try {
      const selected = this.getSafeFilePath(filePath);
      let directory = path.parse(selected).root;
      for (const part of path.dirname(selected).split(path.sep).filter(Boolean)) {
        directory = path.join(directory, part);
        const info = await fs.promises.lstat(directory).catch(async (error: NodeJS.ErrnoException) => {
          if (!isMissing(error)) throw error;
          await fs.promises.mkdir(directory);
          return fs.promises.lstat(directory);
        });
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid private file parent.');
      }
      const named = await fs.promises.lstat(path.dirname(selected));
      parent = await fs.promises.open(path.dirname(selected), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      const pinned = await parent.stat();
      if (named.dev !== pinned.dev || named.ino !== pinned.ino) throw new Error('Private file parent changed.');
      const target = process.platform === 'linux' ? `/proc/self/fd/${parent.fd}/${path.basename(selected)}` : selected;
      handle = await fs.promises.open(
        target,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
        0o600,
      );
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid?.()) throw new Error('App environment file is not privately owned.');
      await handle.chmod(0o600);
      await handle.truncate(0);
      await handle.writeFile(`${content}${EOL}`);
      await handle.sync();
      return true;
    } catch {
      this.logger.error('The private app file could not be written.');
      return false;
    } finally {
      await handle?.close();
      await parent?.close();
    }
  }

  async writeBinaryFile(filePath: string, data: Buffer): Promise<boolean> {
    return this.attempt(async () => {
      await fs.promises.mkdir(this.getSafeFilePath(path.dirname(filePath)), { recursive: true });
      await fs.promises.writeFile(this.getSafeFilePath(filePath), data);
    }, `Error writing binary file ${filePath}`);
  }

  async pathExists(filePath: string): Promise<boolean> {
    return fs.promises
      .access(this.getSafeFilePath(filePath))
      .then(() => true)
      .catch(() => false);
  }

  async copyFile(src: string, dest: string): Promise<boolean> {
    return this.attempt(
      () => fs.promises.copyFile(this.getSafeFilePath(src), this.getSafeFilePath(dest)),
      `Error copying file from ${src} to ${dest}`,
    );
  }

  async createDirectory(dirPath: string): Promise<boolean> {
    return this.attempt(() => fs.promises.mkdir(this.getSafeFilePath(dirPath), { recursive: true }), `Error creating directory ${dirPath}`);
  }

  async createDirectories(dirPaths: string[]): Promise<boolean> {
    for (const dirPath of dirPaths) {
      if (!(await this.createDirectory(this.getSafeFilePath(dirPath)))) {
        return false;
      }
    }
    return true;
  }

  async copyDirectory(src: string, dest: string, options: fs.CopyOptions = {}): Promise<boolean> {
    return this.attempt(
      () => fs.promises.cp(this.getSafeFilePath(src), this.getSafeFilePath(dest), { recursive: true, ...options }),
      `Error copying directory from ${src} to ${dest}`,
    );
  }

  async removeDirectory(dirPath: string): Promise<boolean> {
    return this.attempt(
      () => fs.promises.rm(this.getSafeFilePath(dirPath), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
      `Error removing directory ${dirPath}`,
    );
  }

  async removeFile(filePath: string): Promise<boolean> {
    return this.attempt(() => fs.promises.unlink(this.getSafeFilePath(filePath)).catch(absent), `Error removing file ${filePath}`);
  }

  async listFiles(dirPath: string): Promise<string[]> {
    try {
      return await fs.promises.readdir(this.getSafeFilePath(dirPath));
    } catch (error) {
      this.logger.error(`Error listing files in ${dirPath}:`, error);
      return [];
    }
  }

  async listDirectories(dirPath: string): Promise<string[]> {
    try {
      const entries = await fs.promises.readdir(this.getSafeFilePath(dirPath), { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch {
      const directories: string[] = [];
      for (const name of await this.listFiles(dirPath)) {
        if (await this.isDirectory(path.join(dirPath, name))) directories.push(name);
      }
      return directories;
    }
  }

  async isDirectory(dirPath: string): Promise<boolean> {
    try {
      return (await fs.promises.lstat(this.getSafeFilePath(dirPath))).isDirectory();
    } catch {
      return false;
    }
  }

  async isFile(filePath: string): Promise<boolean> {
    try {
      return (await fs.promises.lstat(this.getSafeFilePath(filePath))).isFile();
    } catch {
      return false;
    }
  }

  async createTempDirectory(prefix: string): Promise<string | null> {
    const directory = await fs.promises.mkdtemp(prefix);
    try {
      await fs.promises.chmod(directory, 0o700);
      if (((await fs.promises.lstat(directory)).mode & 0o777) !== 0o700) throw new Error('The temporary app directory is not private.');
      return directory;
    } catch (error) {
      await fs.promises.rmdir(directory).catch(() => undefined);
      throw error;
    }
  }

  async getStats(filePath: string) {
    return await fs.promises.stat(this.getSafeFilePath(filePath));
  }

  async getFileEtag(filePath: string): Promise<string | null> {
    try {
      const stats = await this.getStats(filePath);
      return `"${stats.size.toString(16)}-${stats.mtime.getTime().toString(16)}"`;
    } catch {
      return null;
    }
  }
}
