import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

export async function replaceFile(file: string, data: string) {
  const mode = await fs.promises.stat(file).then(
    (stat) => stat.mode & 0o777,
    () => undefined,
  );
  const temporary = `${file}.${randomUUID()}`;
  try {
    await fs.promises.writeFile(temporary, data, { flush: true, ...(mode === undefined ? {} : { mode }) });
    if (mode !== undefined) await fs.promises.chmod(temporary, mode);
    await fs.promises.rename(temporary, file);
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

/** For a file mounted on its own, which cannot be swapped. It is never empty on disk, so a power cut cannot lose the passwords in it. */
export async function overwriteFile(file: string, data: string) {
  const bytes = Buffer.from(data);
  const handle = await fs.promises.open(file, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
  try {
    const { size } = await handle.stat();
    const padded = Buffer.concat([bytes, Buffer.alloc(Math.max(0, size - bytes.length), '\n')]);
    await handle.write(padded, 0, padded.length, 0);
    await handle.sync();
    await handle.truncate(bytes.length);
  } finally {
    await handle.close();
  }
}
