import fs, { constants } from 'node:fs/promises';

async function sync(name: string, flags: number) {
  const handle = await fs.open(name, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export const syncDirectory = (directory: string) => sync(directory, constants.O_RDONLY);

/** For private state: refuses anything but the directory itself. */
export const syncExactDirectory = (directory: string) => sync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);

export const syncFile = (file: string) => sync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
