import { absent, readPrivateFile } from '@/common/read-private-file';
import { isRecord } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { isOwnColours, noOwnColours, type OwnColours } from '@runtipi/common/schemas/colour-presets';
import fs from 'node:fs/promises';
import path from 'node:path';

export const maximumLooks = 12;
const maximumBytes = 512 * 1024;

/** What showed before the assistant changed it. Whoever takes it back checks it again. */
export type EarlierLook = { at: number; words: string; look: Record<string, unknown> };
type LookFile = { colours: OwnColours; earlier: EarlierLook[] };
const empty: LookFile = { colours: noOwnColours, earlier: [] };

const isEarlier = (value: unknown): value is EarlierLook =>
  isRecord(value) && Number.isSafeInteger(value.at) && typeof value.words === 'string' && isRecord(value.look);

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
export async function readLooks(dataDir: string, userId: number): Promise<LookFile> {
  const found = await readPrivateFile(fileOf(dataDir, userId), { maximum: maximumBytes }).catch(() => null);
  const value = found && parsed(found.bytes);
  if (!value) return empty;
  return { colours: usable(value.colours), earlier: Array.isArray(value.earlier) ? value.earlier.filter(isEarlier).slice(-maximumLooks) : [] };
}

export async function writeLooks(dataDir: string, userId: number, { colours, earlier }: LookFile) {
  const file = fileOf(dataDir, userId);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const found = await readPrivateFile(file, { maximum: maximumBytes }).catch(() => null);
  // What cannot be read here is put aside, not lost.
  if (!found || !parsed(found.bytes)) await fs.rename(file, `${file}.unread`).catch(absent);
  await writePrivateFile(file, `${JSON.stringify({ version: 1, colours, earlier: earlier.slice(-maximumLooks) })}\n`);
}
