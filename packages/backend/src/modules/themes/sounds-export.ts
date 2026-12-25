import { sha256Hex } from '@/common/values';
import { type } from 'arktype';
import { SoundProblem } from './sound-file';
import {
  checkOwnSound,
  isSoundName,
  type OwnSounds,
  readOwnSounds,
  soundsFolder,
  type ThemeSoundsService,
  writeOwnSounds,
} from './theme-sounds.service';

const stateSchema = type({ version: '1', sounds: { '[string]': 'unknown' } }).onUndeclaredKey('reject');
type SoundsState = typeof stateSchema.infer;
type Saved = { state: SoundsState; assets: { id: string; data: Buffer }[] };

export const isSoundsState = (value: unknown): value is SoundsState => stateSchema.allows(value) && Object.keys(value.sounds).length <= 200;

/** The own sounds of one account. */
export async function exportSounds(store: ThemeSoundsService, ownerId: number): Promise<{ saved: Saved | null; notes: string[] }> {
  const sounds: OwnSounds = {};
  const assets = new Map<string, Buffer>();
  const lost: string[] = [];
  for (const [event, sound] of Object.entries(await store.list(ownerId))) {
    const found = await store.read(ownerId, sound.digest).catch(() => null);
    if (found && isSoundName(event)) {
      sounds[event] = sound;
      assets.set(sound.digest, found.bytes);
    } else lost.push(sound.name);
  }
  return {
    saved: assets.size ? { state: { version: 1, sounds }, assets: [...assets].map(([id, data]) => ({ id, data })) } : null,
    notes: lost.length ? [`These sounds of yours are not in this backup, because their files are damaged: ${lost.join(', ')}`.slice(0, 399)] : [],
  };
}

/** The files a restore has to write. Sounds that were chosen here for other events stay, and so do all with a backup without any. */
export async function importSounds(store: ThemeSoundsService, ownerId: number, saved?: Saved) {
  const files: { relative: string; data: Buffer }[] = [];
  if (!saved) return { files, notes: [] };
  const known = readOwnSounds(saved.state);
  const pieces = new Map(saved.assets.map(({ id, data }) => [id, data]));
  const sounds: OwnSounds = {};
  const left = Object.keys(saved.state.sounds).filter((event) => !Object.hasOwn(known, event));
  for (const [event, { name, digest }] of Object.entries(known)) {
    const data = pieces.get(digest);
    if (!data || sha256Hex(data) !== digest) throw new Error('A sound in this backup is damaged.');
    try {
      if (isSoundName(event)) sounds[event] = checkOwnSound(name, data);
    } catch (error) {
      if (!(error instanceof SoundProblem)) throw error;
      left.push(event);
      continue;
    }
    const relative = `${soundsFolder(ownerId)}/${digest}`;
    if (!files.some((file) => file.relative === relative)) files.push({ relative, data });
  }
  if (files.length)
    files.push({ relative: `${soundsFolder(ownerId)}/list.json`, data: Buffer.from(writeOwnSounds({ ...(await store.list(ownerId)), ...sounds })) });
  return {
    files,
    notes: left.length ? [`This Orbis cannot play these sounds of yours, so they were left out: ${left.join(', ')}`.slice(0, 399)] : [],
  };
}
