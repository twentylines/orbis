import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentGitBranch, nativeGit, resolveGitHead, resolveGitRef } from '../native-git';

const temps: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of temps.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('native Git store transport and ref resolution', () => {
  it('resolves HEAD, branch, loose refs, and packed-refs without spawning git', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-native-git-'));
    temps.push(dir);
    execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@orbis.local']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Orbis Test']);
    await fs.writeFile(path.join(dir, 'README.md'), 'hello\n');
    await fs.symlink('README.md', path.join(dir, 'link'));
    execFileSync('git', ['-C', dir, 'add', 'README.md', 'link']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });

    const expectedSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    await fs.unlink(path.join(dir, 'link'));
    await nativeGit.resetBranch({ dir, branch: 'main', sha: expectedSha });
    expect(await fs.readlink(path.join(dir, 'link'))).toBe('README.md');
    expect(await currentGitBranch(dir)).toBe('main');
    expect(await resolveGitHead(dir)).toBe(expectedSha);
    expect(await resolveGitRef(dir, 'HEAD')).toBe(expectedSha);
    expect(await resolveGitRef(dir, 'main')).toBe(expectedSha);

    execFileSync('git', ['-C', dir, 'pack-refs', '--all']);
    expect(await resolveGitHead(dir)).toBe(expectedSha);
    expect(await resolveGitRef(dir, 'main')).toBe(expectedSha);
  });

  it('rejects non-HTTP protocols, option injection, and invalid refs before executing git', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-native-git-bad-'));
    temps.push(dir);
    for (const badUrl of ['file:///etc/passwd', 'ssh://git@example.com/repo.git', '--upload-pack=evil', 'ext::sh -c id']) {
      await expect(nativeGit.clone({ dir: path.join(dir, 'out'), url: badUrl })).rejects.toThrow(/HTTP or HTTPS/);
    }
    await expect(nativeGit.clone({ dir: path.join(dir, 'out'), url: 'https://example.invalid/repo.git', ref: '--evil' })).rejects.toThrow(
      /Invalid Git reference/,
    );
    await expect(nativeGit.resetBranch({ dir, branch: 'main', sha: 'not-a-sha' })).rejects.toThrow(/Invalid Git commit SHA/);
  });

  it('aborts a stalled HTTP clone within its idle/operation timeout', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-native-git-stall-'));
    temps.push(dir);
    const server = http.createServer((_req, _res) => {
      // Intentionally stall without sending response headers.
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');

    const started = Date.now();
    await expect(
      nativeGit.clone({
        dir: path.join(dir, 'clone'),
        url: `http://127.0.0.1:${address.port}/repo.git`,
        idleTimeoutMs: 1000,
        operationTimeoutMs: 1500,
      }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('gives up a download at once when Orbis stops', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-native-git-stop-'));
    temps.push(dir);
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const server = http.createServer(() => asked());
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    vi.resetModules();
    const own = await import('../native-git');
    const clone = expect(own.nativeGit.clone({ dir: path.join(dir, 'clone'), url: `http://127.0.0.1:${address.port}/repo.git` })).rejects.toThrow();
    await waiting;
    const started = Date.now();
    own.stopGit();
    await clone;
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
