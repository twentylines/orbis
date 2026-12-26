import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const FOR_CONTAINERS = /:(?:container_file_t|container_ro_file_t|container_share_t|svirt_sandbox_file_t):s0$/;
const MOST = 200;

/** Neither Node nor the tools in this image can read these labels, but `tar` writes them into its headers. */
function labels(folders: string[]) {
  return new Promise<string[]>((resolve) => {
    const tar = execFile(
      'tar',
      ['-cf', '-', '--format=pax', '--xattrs', '--xattrs-include=security.selinux', '--no-recursion', '--null', '-T', '-'],
      { encoding: 'latin1', timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      (_error, stdout) => resolve([...stdout.matchAll(/SCHILY\.xattr\.security\.selinux=([^\0\n]+)/g)].map(([, label = '']) => label)),
    );
    tar.stdin?.on('error', () => undefined);
    tar.stdin?.end(folders.map((folder) => `${folder}\0`).join(''));
  });
}

const subfolders = async (folder: string) =>
  (await fs.readdir(folder, { withFileTypes: true }).catch((): Dirent[] => []))
    .filter((one) => one.isDirectory())
    .map(({ name }) => path.join(folder, name));

/**
 * Whether SELinux keeps containers from the data of an app, as in a folder that Runtipi made. What is created in a folder
 * gets its label, so the nearest one that exists counts for a new app.
 */
export async function keptFromContainers(dataDir: string) {
  let top = dataDir;
  while (top !== path.dirname(top) && !(await fs.stat(top).catch(() => undefined))) top = path.dirname(top);
  const folders = [top];
  if (top === dataDir) {
    const first = await subfolders(top);
    folders.push(...first, ...(await Promise.all(first.slice(0, MOST).map(subfolders))).flat());
  }
  return (await labels(folders.slice(0, MOST))).some((label) => !FOR_CONTAINERS.test(label));
}
