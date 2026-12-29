import { KeyedQueue } from '@/common/keyed-queue';
import { sha256Hex } from '@/common/values';
import { writePrivateFile, allowExisting } from '@/common/write-private-file';
import { absent, readPrivateFile, isMissing } from '@/common/read-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { imageDimensionsFromData } from 'image-dimensions';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DesktopPreferencesService } from './desktop-preferences.service';
import { previewPicture } from './wallpaper-search';
import { WALLPAPER_LIMIT } from './desktop-wallpaper-limits';

export { WALLPAPER_LIMIT };
const TYPES = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as const;

export function metadata(data: Buffer, hash = sha256Hex(data)) {
  let size: ReturnType<typeof imageDimensionsFromData>;
  try {
    size = imageDimensionsFromData(data);
  } catch {
    throw new BadRequestException('Choose a readable PNG, JPEG or WebP image.');
  }
  if (!data.length || data.length > WALLPAPER_LIMIT || !size || !(size.type in TYPES)) {
    throw new BadRequestException('Choose a PNG, JPEG or WebP image up to 32 MB.');
  }
  if (![size.width, size.height].every((value) => Number.isInteger(value) && value > 0 && value <= 16384) || size.width * size.height > 64_000_000) {
    throw new BadRequestException('Use an image up to 64 megapixels, with neither side larger than 16,384 pixels.');
  }
  return {
    hash,
    width: size.width,
    height: size.height,
    mime: TYPES[size.type as keyof typeof TYPES],
  };
}

@Injectable()
export class DesktopWallpaperService {
  private readonly operations = new KeyedQueue<number>();

  constructor(
    private readonly config: ConfigurationService,
    private readonly preferences: DesktopPreferencesService,
  ) {}

  private async file(userId: number, create = false) {
    if (!Number.isSafeInteger(userId) || userId < 1) throw new BadRequestException('Invalid account.');
    const base = path.resolve(this.config.get('directories').dataDir);
    const state = path.join(base, 'state');
    const directory = path.join(state, 'wallpapers');
    for (const folder of [state, directory]) {
      if (create) await fs.mkdir(folder, { mode: 0o700 }).catch(allowExisting);
      const details = await fs.lstat(folder);
      if (
        !details.isDirectory() ||
        details.isSymbolicLink() ||
        (folder === directory ? details.uid !== process.getuid?.() || details.mode & 0o077 : details.mode & 0o002)
      ) {
        throw new BadRequestException('Wallpaper storage needs a permissions review.');
      }
    }
    return path.join(directory, `${userId}.image`);
  }

  private async readFile(file: string) {
    const fail = () => new BadRequestException('Stored wallpaper needs a permissions review.');
    return (await readPrivateFile(file, { maximum: WALLPAPER_LIMIT, fail })).bytes;
  }

  async read(userId: number, version?: string) {
    if (version !== undefined && !/^[a-f0-9]{64}$/.test(version)) throw new NotFoundException('Wallpaper not found.');
    const preview = version && previewPicture(userId, version);
    if (preview) return { ...metadata(preview, version), data: preview };
    try {
      const file = await this.file(userId);
      for (const candidate of [file, `${file}.saved`, `${file}.web`, `${file}.web.saved`]) {
        const data = await this.readFile(candidate).catch(absent);
        if (!data) continue;
        const hash = sha256Hex(data);
        if (version !== undefined && version !== hash) continue;
        return { ...metadata(data, hash), data };
      }
      throw new NotFoundException('Wallpaper not found.');
    } catch (error) {
      if (isMissing(error)) throw new NotFoundException('Wallpaper not found.');
      throw error;
    }
  }

  async info(userId: number) {
    try {
      const { data: _data, ...info } = await this.read(userId);
      return { available: true, ...info };
    } catch (error) {
      if (error instanceof NotFoundException) return { available: false };
      throw error;
    }
  }

  savePicture(userId: number, hash: string) {
    const data = previewPicture(userId, hash);
    if (!data) throw new NotFoundException('This wallpaper preview expired. Search again.');
    return this.store(userId, data, '.web');
  }

  upload(userId: number, data: Buffer) {
    return this.store(userId, data, '');
  }

  private store(userId: number, data: Buffer, suffix: string) {
    const info = metadata(data);
    return this.operations.run(userId, async () => {
      const file = (await this.file(userId, true)) + suffix;
      const previous = await this.readFile(file).catch(absent);
      await this.readFile(`${file}.saved`).catch(absent);
      const selected = (await this.preferences.read(userId)).appearance?.wallpaperImage;
      // Retain the selected image if navigation interrupts upload before preferences save.
      if (previous && (!selected || sha256Hex(previous) === selected)) {
        await writePrivateFile(`${file}.saved`, previous);
      }
      await writePrivateFile(file, data);
      return info;
    });
  }

  remove(userId: number) {
    return this.operations.run(userId, async () => {
      try {
        const file = await this.file(userId);
        const current = await this.readFile(file).catch(absent);
        const saved = await this.readFile(`${file}.saved`).catch(absent);
        if (current) await fs.unlink(file);
        if (saved) await fs.unlink(`${file}.saved`);
        for (const suffix of ['.web', '.web.saved']) await fs.unlink(file + suffix).catch(absent);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      return { removed: true };
    });
  }
}
