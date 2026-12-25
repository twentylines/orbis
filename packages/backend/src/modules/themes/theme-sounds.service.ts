import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { syncDirectory } from '@/common/sync-directory';
import { SHA256, sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { type SoundName, sounds as events } from '@runtipi/common/schemas/theme/registry';
import { type } from 'arktype';
import fs from 'node:fs/promises';
import path from 'node:path';
import { maximumSound, readSound, SoundProblem, soundTypes } from './sound-file';

const soundSchema = type({
  name: '0 < string <= 200',
  type: type.enumerated(...soundTypes),
  seconds: '0 < number <= 11',
  bytes: `0 < number.integer <= ${maximumSound}`,
  digest: type(SHA256),
}).onUndeclaredKey('reject');
export type OwnSound = typeof soundSchema.infer;
const listSchema = type({ version: '1', sounds: { '[string]': 'unknown' } });
export type OwnSounds = Partial<Record<SoundName, OwnSound>>;

export const isSoundName = (name: string): name is SoundName => Object.hasOwn(events, name);
export const soundsFolder = (ownerId: number) => `themes/sounds/${ownerId}`;
const LIST = 'list.json';

/** Only what is a sound of this Orbis. One entry that is not does not take the others with it. */
export function readOwnSounds(value: unknown): OwnSounds {
  const list = listSchema.assert(value);
  return Object.fromEntries(Object.entries(list.sounds).filter(([name, sound]) => isSoundName(name) && soundSchema.allows(sound)));
}
export const writeOwnSounds = (sounds: OwnSounds) => `${JSON.stringify({ version: 1, sounds })}\n`;

/** The name is only shown, so it may be anything that fits into one line. */
export const soundTitle = (name: string) => {
  const line = [
    ...name
      .normalize('NFC')
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
      .trim(),
  ]
    .slice(0, 100)
    .join('');
  return line.slice(0, 200) || 'Own sound';
};

/** Checks a file somebody chose, and says in words why it cannot be used. */
export function checkOwnSound(name: string, bytes: Buffer): OwnSound {
  return { name: soundTitle(name), ...readSound(bytes), bytes: bytes.length, digest: sha256Hex(bytes) };
}

/** Sounds that an account plays in place of those of a theme. They are never part of a theme. */
@Injectable()
export class ThemeSoundsService {
  private readonly writes = new KeyedQueue<number>();

  constructor(
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  private place(ownerId: number, ...names: string[]) {
    return path.join(this.config.get('directories').dataDir, 'state', soundsFolder(ownerId), ...names);
  }

  /** A list that is damaged is an empty one. A disk that fails is not. */
  async list(ownerId: number): Promise<OwnSounds> {
    const found = await readPrivateFile(this.place(ownerId, LIST), { maximum: 65_536 }).catch(absent);
    if (!found) return {};
    try {
      return readOwnSounds(JSON.parse(found.bytes.toString()));
    } catch (error) {
      this.logger.error('The list of own sounds is damaged, so the sounds of the theme are used', error);
      return {};
    }
  }

  async read(ownerId: number, digest: string): Promise<{ bytes: Buffer; type: string }> {
    const sound = Object.values(await this.list(ownerId)).find((entry) => entry.digest === digest);
    const found = sound && (await readPrivateFile(this.place(ownerId, sound.digest), { maximum: maximumSound }).catch(absent));
    if (!sound || !found || sha256Hex(found.bytes) !== digest) throw new NotFoundException('This sound is not there. Choose the file again.');
    return { bytes: found.bytes, type: sound.type };
  }

  async put(ownerId: number, event: string, name: string, bytes: Buffer): Promise<OwnSound> {
    if (!isSoundName(event)) throw new NotFoundException('Orbis has no sound with this name.');
    let sound: OwnSound;
    try {
      sound = checkOwnSound(name, bytes);
    } catch (error) {
      throw error instanceof SoundProblem ? new UnprocessableEntityException(error.message) : error;
    }
    await this.writes.run(ownerId, async () => {
      const sounds = await this.list(ownerId);
      if (await fs.mkdir(this.place(ownerId), { recursive: true, mode: 0o700 })) {
        await syncDirectory(path.dirname(this.place(ownerId)));
        await syncDirectory(path.dirname(path.dirname(this.place(ownerId))));
      }
      await writePrivateFile(this.place(ownerId, sound.digest), bytes);
      await this.save(ownerId, { ...sounds, [event]: sound });
    });
    return sound;
  }

  async remove(ownerId: number, event: string) {
    if (!isSoundName(event)) throw new NotFoundException('Orbis has no sound with this name.');
    await this.writes.run(ownerId, async () => {
      const { [event]: removed, ...sounds } = await this.list(ownerId);
      if (removed) await this.save(ownerId, sounds);
    });
  }

  private async save(ownerId: number, sounds: OwnSounds) {
    await writePrivateFile(this.place(ownerId, LIST), writeOwnSounds(sounds));
    const kept = new Set([LIST, ...Object.values(sounds).map(({ digest }) => digest)]);
    for (const name of await fs.readdir(this.place(ownerId))) if (!kept.has(name)) await fs.rm(this.place(ownerId, name), { force: true });
  }
}
