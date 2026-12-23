import { sha256Hex } from '@/common/values';
import { constants } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appComposeEnvironment } from './app-compose-environment';

const fail = () => new Error('Restored volume configuration could not be prepared safely.');
const execute = promisify(execFile);
export async function readEffectiveAppCompose(
  args: readonly string[],
  signal?: AbortSignal,
  options?: { keepRelativePaths?: true; resolveImageDigests?: true; localSocket?: true },
): Promise<unknown> {
  try {
    const config = [...args, 'config', '--format', 'json'];
    if (options?.keepRelativePaths) config.push('--no-path-resolution');
    if (options?.resolveImageDigests) config.push('--resolve-image-digests');
    const { stdout } = await execute('docker-compose', config, {
      encoding: 'utf8',
      env: appComposeEnvironment(options?.localSocket),
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
      killSignal: 'SIGKILL',
      signal,
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    const { stderr, code, killed } = error as { stderr?: string; code?: unknown; killed?: boolean };
    const reason =
      stderr?.trim().split('\n').at(-1) ||
      (typeof code === 'string' ? code : killed ? 'It did not finish within 30 seconds.' : 'Its answer could not be read.');
    throw new Error(`Docker Compose could not prepare the app: ${reason.slice(0, 500)}`);
  }
}
async function openComposeInvocation(options: { bytes: Buffer; project: string; directory: string; projectDirectory: string }) {
  if (
    process.platform !== 'linux' ||
    !path.isAbsolute(options.directory) ||
    !path.isAbsolute(options.projectDirectory) ||
    path.resolve(options.directory) !== options.directory ||
    path.resolve(options.projectDirectory) !== options.projectDirectory
  )
    throw fail();
  await fs.mkdir(options.directory, { recursive: true, mode: 0o700 });
  if ((await fs.realpath(options.directory)) !== options.directory) throw fail();
  const parent = await fs.open(options.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let output: FileHandle | undefined;
  let input: FileHandle | undefined;
  let file: string | undefined;
  try {
    const stat = await parent.stat();
    if (!stat.isDirectory() || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) throw fail();
    file = `/proc/self/fd/${parent.fd}/${randomUUID()}.json`;
    output = await fs.open(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await output.writeFile(options.bytes);
    input = await fs.open(`/proc/self/fd/${output.fd}`, constants.O_RDONLY);
    const before = await output.stat();
    const after = await input.stat();
    if (before.dev !== after.dev || before.ino !== after.ino || after.size !== options.bytes.length) throw fail();
    await fs.unlink(file);
    file = undefined;
    await output.close();
    output = undefined;
    const descriptor = input;
    input = undefined;
    let closed = false;
    return {
      args: ['--project-name', options.project, '--project-directory', options.projectDirectory, '--file', '/proc/self/fd/3'],
      fd: descriptor.fd,
      release: async () => {
        if (closed) return;
        closed = true;
        await descriptor.close();
      },
    };
  } finally {
    await output?.close();
    await input?.close();
    if (file) await fs.unlink(file).catch(() => undefined);
    await parent.close();
  }
}

export async function prepareFrozenUpdateInvocation(options: { effective: unknown; project: string; directory: string; projectDirectory: string }) {
  const bytes = Buffer.from(JSON.stringify(options.effective));
  if (bytes.length > 16 * 1024 * 1024) throw fail();
  const invocation = await openComposeInvocation({ ...options, bytes });
  return { ...invocation, sha256: sha256Hex(bytes) };
}
