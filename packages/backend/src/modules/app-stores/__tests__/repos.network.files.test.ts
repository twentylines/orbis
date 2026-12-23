import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { type RequestListener, type Server, createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from '@/common/constants';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { nativeGit, resolveGitHead } from '../native-git';
import { ReposHelpers } from '../repos.helpers';

const servers: Server[] = [];
const temps: string[] = [];
const serve = async (listener: RequestListener) => {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Loopback listener did not bind');
  return `http://127.0.0.1:${address.port}/repository.git`;
};

const initCommit = async (directory: string, content: string, message: string) => {
  execFileSync('git', ['init', '-b', 'main', directory], { stdio: 'ignore' });
  execFileSync('git', ['-C', directory, 'config', 'user.email', 'fixture@example.invalid']);
  execFileSync('git', ['-C', directory, 'config', 'user.name', 'Fixture']);
  await fs.promises.writeFile(path.join(directory, 'catalogue.json'), content);
  execFileSync('git', ['-C', directory, 'add', 'catalogue.json']);
  execFileSync('git', ['-C', directory, 'commit', '-m', message], { stdio: 'ignore' });
  return execFileSync('git', ['-C', directory, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
};

describe('repository locks and real Git network cancellation', () => {
  const configuration = mock<ConfigurationService>();
  const logger = mock<LoggerService>();
  const filesystem = new FilesystemService(logger);
  const slug = 'network-fixture';
  const reposPath = path.join(DATA_DIR, 'repos');
  const repoPath = path.join(reposPath, slug);
  let helpers: ReposHelpers;

  beforeEach(async () => {
    await fs.promises.rm(reposPath, { recursive: true, force: true });
    configuration.get.calledWith('directories').mockReturnValue({ dataDir: DATA_DIR } as never);
    const realClone = nativeGit.clone.bind(nativeGit);
    const realFetch = nativeGit.fetch.bind(nativeGit);
    vi.spyOn(nativeGit, 'clone').mockImplementation((options) => realClone({ ...options, idleTimeoutMs: 1000, operationTimeoutMs: 1500 }));
    vi.spyOn(nativeGit, 'fetch').mockImplementation((options) => realFetch({ ...options, idleTimeoutMs: 1000, operationTimeoutMs: 1500 }));
    helpers = new ReposHelpers(logger, configuration, filesystem);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await fs.promises.rm(reposPath, { recursive: true, force: true });
    for (const dir of temps.splice(0)) {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it('cancels an actual stalled clone and holds queued removal until staging cleanup finishes', async () => {
    const requested = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const cleanupEntered = Promise.withResolvers<void>();
    const finishCleanup = Promise.withResolvers<void>();
    const url = await serve((request) => {
      request.resume();
      request.socket.on('close', disconnected.resolve);
      requested.resolve();
    });
    const remove = fs.promises.rm.bind(fs.promises);
    const stagingRemoval = vi.spyOn(fs.promises, 'rm').mockImplementation(async (directory, options) => {
      if (String(directory).startsWith(path.join(reposPath, `.${slug}-clone-`))) {
        cleanupEntered.resolve();
        await finishCleanup.promise;
      }
      return remove(directory, options);
    });
    const deleteRepo = vi.spyOn(filesystem, 'removeDirectory');
    const clone = helpers.cloneRepo(url, slug);
    await requested.promise;
    const deletion = helpers.deleteRepo(slug);
    try {
      await cleanupEntered.promise;
      expect(deleteRepo).not.toHaveBeenCalled();
      expect(await filesystem.pathExists(repoPath)).toBe(false);
      expect((await fs.promises.readdir(reposPath)).some((name) => name.startsWith(`.${slug}-clone-`))).toBe(true);
    } finally {
      finishCleanup.resolve();
    }
    expect((await clone).success).toBe(false);
    expect(await deletion).toMatchObject({ success: true });
    await disconnected.promise;
    expect(stagingRemoval).toHaveBeenCalled();
    expect(deleteRepo).toHaveBeenCalledExactlyOnceWith(repoPath);
    expect(await fs.promises.readdir(reposPath)).toEqual([]);
  });

  it('keeps an actual last-good Git checkout after a timed-out refresh and releases its lock', async () => {
    const disconnected = Promise.withResolvers<void>();
    const url = await serve((request) => {
      request.resume();
      request.socket.on('close', disconnected.resolve);
    });
    const sha = await initCommit(repoPath, '{"fixture":"last-good"}\n', 'Synthetic fixture');
    const configPath = path.join(repoPath, 'catalogue.json');

    expect((await helpers.pullRepo(url, slug)).success).toBe(false);
    await disconnected.promise;
    expect(await resolveGitHead(repoPath)).toBe(sha);
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe('{"fixture":"last-good"}\n');
    expect(await fs.promises.readdir(reposPath)).toEqual([slug]);
    expect(await helpers.cloneRepo(url, slug)).toEqual({ success: true, message: '' });
  });

  it('clones a real pack, preserves it after a mid-pack timeout, then refreshes successfully', async () => {
    const remoteDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'orbis-repos-remote-'));
    temps.push(remoteDir);
    const firstSha = await initCommit(remoteDir, JSON.stringify({ version: 1 }), 'Version 1');
    let stall = false;
    let serverError = false;
    const packet = (value: string) => Buffer.concat([Buffer.from((Buffer.byteLength(value) + 4).toString(16).padStart(4, '0')), Buffer.from(value)]);
    const url = await serve((request, response) => {
      if (request.method === 'GET') {
        const refs = execFileSync('git', ['upload-pack', '--stateless-rpc', '--advertise-refs', remoteDir]);
        response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
        response.end(Buffer.concat([packet('# service=git-upload-pack\n'), Buffer.from('0000'), refs]));
      } else {
        if (serverError) {
          request.resume();
          response.writeHead(500);
          response.end('Temporary fixture failure');
          return;
        }
        const pack = spawn('git', ['upload-pack', '--stateless-rpc', remoteDir]);
        request.pipe(pack.stdin);
        response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' });
        let sent = 0;
        pack.stdout.on('data', (chunk: Buffer) => {
          if (stall) {
            if (sent < 16) {
              const slice = chunk.subarray(0, 16 - sent);
              sent += slice.length;
              response.write(slice);
            }
            pack.kill('SIGKILL');
            return;
          }
          response.write(chunk);
        });
        pack.on('close', () => {
          if (!stall) response.end();
        });
      }
    });

    expect(await helpers.cloneRepo(url, slug)).toEqual({ success: true, message: '' });
    const configPath = path.join(repoPath, 'catalogue.json');
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe('{"version":1}');
    await fs.promises.writeFile(path.join(remoteDir, 'catalogue.json'), JSON.stringify({ version: 2 }));
    execFileSync('git', ['-C', remoteDir, 'add', 'catalogue.json']);
    execFileSync('git', ['-C', remoteDir, 'commit', '-m', 'Version 2'], { stdio: 'ignore' });
    const secondSha = execFileSync('git', ['-C', remoteDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const unhandled: unknown[] = [];
    const observeRejection = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', observeRejection);
    try {
      serverError = true;
      expect((await helpers.pullRepo(url, slug)).success).toBe(false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(await resolveGitHead(repoPath)).toBe(firstSha);
      expect(await fs.promises.readFile(configPath, 'utf8')).toBe('{"version":1}');
    } finally {
      process.removeListener('unhandledRejection', observeRejection);
      serverError = false;
    }

    stall = true;
    expect((await helpers.pullRepo(url, slug)).success).toBe(false);
    expect(await resolveGitHead(repoPath)).toBe(firstSha);
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe('{"version":1}');
    expect(await fs.promises.readdir(reposPath)).toEqual([slug]);

    stall = false;
    expect(await helpers.pullRepo(url, slug)).toEqual({ success: true, message: '' });
    expect(await resolveGitHead(repoPath)).toBe(secondSha);
    expect(await fs.promises.readFile(configPath, 'utf8')).toBe('{"version":2}');
    expect(await fs.promises.readdir(reposPath)).toEqual([slug]);
  });
});
