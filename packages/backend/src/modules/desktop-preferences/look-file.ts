import { absent, readPrivateFile } from '@/common/read-private-file';
import { isRecord } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { isOwnColours, noOwnColours, type OwnColours } from '@runtipi/common/schemas/colour-presets';
import fs from 'node:fs/promises';
import path from 'node:path';

const maximumBytes = 512 * 1024;

/** One damaged preset does not take the others with it. */
function usable(value: unknown): OwnColours {
  if (isOwnColours(value)) return value;
  if (!isRecord(value) || !Array.isArray(value.presets)) return noOwnColours;
  const presets: OwnColours['presets'] = [];
  for (const preset of value.presets) if (isOwnColours({ chosen: null, presets: [...presets, preset] })) presets.push(preset);
  return { chosen: presets.find(({ id }) => id === value.chosen)?.id ?? null, presets };
}

const fileOf = (dataDir: string, userId: number) => path.join(dataDir, 'state', 'looks', `${userId}.json`);

function parsed(bytes: Buffer) {
  try {
    const value: unknown = JSON.parse(bytes.toString());
    return isRecord(value) && value.version === 1 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Own colours stand beside the preferences, not in them: an Orbis that does not know them drops unknown preferences when it saves.
 * It shows the built-in preset instead, and after the next update the own ones are still here.
 */
export async function readOwnColours(dataDir: string, userId: number): Promise<OwnColours> {
  const found = await readPrivateFile(fileOf(dataDir, userId), { maximum: maximumBytes }).catch(() => null);
  return usable((found && parsed(found.bytes))?.colours);
}

export async function writeOwnColours(dataDir: string, userId: number, colours: OwnColours) {
  const file = fileOf(dataDir, userId);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const found = await readPrivateFile(file, { maximum: maximumBytes }).catch(() => null);
  // What cannot be read here is put aside, not lost.
  if (!found || !parsed(found.bytes)) await fs.rename(file, `${file}.unread`).catch(absent);
  await writePrivateFile(file, `${JSON.stringify({ version: 1, colours })}\n`);
}
