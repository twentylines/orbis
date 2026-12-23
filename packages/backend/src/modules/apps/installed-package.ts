import path from 'node:path';
import type { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { appInfoSchema } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import { type } from 'arktype';
import { readAppPackageAsset } from '../app-stores/app-package-links';

type Reader = { filesystem: FilesystemService; logger: LoggerService };

/** Reads the metadata of a Runtipi package: `undefined` without one, `null` when it is invalid. Whether a store still offers it is `available`. */
export async function readPackageInfo({ filesystem, logger }: Reader, appUrn: AppUrn, directory: string, includeDescription: boolean) {
  const config = path.join(directory, 'config.json');
  if (!(await filesystem.isFile(config))) return;
  const info = appInfoSchema({ ...JSON.parse((await filesystem.readTextFile(config)) ?? '{}'), urn: appUrn });
  if (info instanceof type.errors) {
    logger.error(`App ${appUrn} config error:`);
    logger.error(info.summary);
    return null;
  }
  if (!includeDescription) return { ...info, description: '' };
  const description = await readAppPackageAsset(directory, 'metadata/description.md').catch(() => undefined);
  return { ...info, description: description?.bytes.toString('utf8') ?? '' };
}

/** Reads an optional file of a package. An unreadable one counts as missing. */
export async function readOptional<T>(filesystem: FilesystemService, file: string, read: (file: string) => Promise<T>): Promise<T | null> {
  return (await filesystem.isFile(file)) ? read(file) : null;
}
