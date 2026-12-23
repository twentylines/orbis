import { isPrivateDirectory } from '@/common/read-private-file';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';

export class BackupRequirementError extends Error {}

export async function privateBackupDirectory(directory: string) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!isPrivateDirectory(await fs.lstat(directory))) throw new BackupRequirementError('Full backups need a private storage directory.');
  if ((await fs.realpath(directory)) !== path.resolve(directory))
    throw new BackupRequirementError('Full backup storage cannot contain symbolic links.');
}

export async function archiveBackup(content: string, archive: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const output = await fs.open(archive, 'wx', 0o600);
  const child = spawn(
    'tar',
    ['--format=pax', '--no-xattrs', ...(process.platform === 'darwin' ? ['--no-fflags'] : []), '-cf', '-', '-C', content, '.'],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    },
  );
  let hasErrors = false;
  child.stderr.on('data', () => {
    hasErrors = true;
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 && !hasErrors ? resolve() : reject(new Error('The backup archive could not be completed.'))));
  });
  // Attach a handler before streaming so an early process failure is never unhandled.
  const failed = exited.catch((error) => {
    child.stdout.destroy(error);
    throw error;
  });
  failed.catch(() => undefined);
  try {
    await Promise.all([
      pipeline(
        child.stdout,
        async (chunks: AsyncIterable<Buffer>) => {
          for await (const chunk of chunks) {
            let offset = 0;
            while (offset < chunk.length) {
              const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset);
              if (!bytesWritten) throw new BackupRequirementError('The backup archive could not be written.');
              offset += bytesWritten;
            }
          }
        },
        { signal },
      ),
      failed,
    ]);
    await output.sync();
  } finally {
    child.kill();
    await output.close();
  }
}
