import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { canonicalJson, isRecord, UUID_V4 } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';

/** One value that changed. Without `before` or `after` it was not there at that time. */
export type ChangedValue = { path: string[]; before?: unknown; after?: unknown };
/** Everything one step of an assistant changed about the look. `undoes` names the step it took back. */
export type LookStep = { id: string; at: number; undoes?: string; values: ChangedValue[] };

export const LOOK_STEP_HEADER = 'x-orbis-look-step';
const maximumSteps = 20;
const maximumBytes = 512 * 1024;
const whole = new Set(['bounds', 'lightMaterial', 'darkMaterial']);
const isWhole = (at: readonly string[]) => whole.has(at.at(-1) ?? '') || (at[0] === 'widgets' && at.length === 2);

/** The values that differ, down to single settings. Lists, window places and the widgets of one place count as one value. */
export function changedValues(before: unknown, after: unknown, at: string[] = []): ChangedValue[] {
  if (canonicalJson(before) === canonicalJson(after)) return [];
  if (!isRecord(before) || !isRecord(after) || isWhole(at))
    return [{ path: at, ...(before !== undefined && { before }), ...(after !== undefined && { after }) }];
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => changedValues(before[key], after[key], [...at, key]));
}

/** A step that is saved in several places, or taken back halfway, is one change from the first state to the last. */
function together(values: readonly ChangedValue[]): ChangedValue[] {
  const byPath = new Map<string, ChangedValue>();
  for (const value of values) {
    const key = value.path.join('\0');
    const { before } = byPath.get(key) ?? value;
    byPath.set(key, { path: value.path, ...(before !== undefined && { before }), ...(value.after !== undefined && { after: value.after }) });
  }
  return [...byPath.values()].filter(({ before, after }) => canonicalJson(before) !== canonicalJson(after));
}

/** Keeps what an assistant changed about the look of one account, so that it can put it back. */
@Injectable()
export class LookChangesService {
  private readonly writes = new KeyedQueue<number>();

  constructor(
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  private file(userId: number) {
    return path.join(this.config.get('directories').dataDir, 'state', 'desktop', `${userId}.changes.json`);
  }

  private async load(userId: number): Promise<LookStep[]> {
    const found = await readPrivateFile(this.file(userId), { maximum: 2 * maximumBytes }).catch(absent);
    if (!found) return [];
    const saved: unknown = JSON.parse(found.bytes.toString());
    return isRecord(saved) && Array.isArray(saved.steps) ? (saved.steps as LookStep[]) : [];
  }

  /** The newest first. */
  async read(userId: number): Promise<LookStep[]> {
    const steps = await this.writes.run(userId, () => this.load(userId)).catch(() => []);
    return [...steps].reverse();
  }

  /** `step` is what the assistant calls this change, so that one that is saved in several places is undone as a whole. */
  async record(userId: number, step: string | undefined, before: Record<string, unknown>, after: Record<string, unknown>) {
    const values = changedValues(before, after);
    if (!values.length) return;
    const [name, undoes] = (step ?? '').split(' ');
    const id = name && UUID_V4.test(name) ? name : randomUUID();
    await this.writes
      .run(userId, async () => {
        const saved = await this.load(userId).catch(() => []);
        const same = saved.find((one) => one.id === id);
        const all = together([...(same?.values ?? []), ...values]);
        const steps = [
          ...saved.filter((one) => one !== same),
          ...(all.length ? [{ id, at: Date.now(), ...(undoes && UUID_V4.test(undoes) && { undoes }), values: all }] : []),
        ].slice(-maximumSteps);
        let text = JSON.stringify({ version: 1, steps });
        while (text.length > maximumBytes && steps.length > 1) {
          steps.shift();
          text = JSON.stringify({ version: 1, steps });
        }
        const file = this.file(userId);
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await writePrivateFile(file, text);
      })
      .catch((error) => this.logger.error('A change of the look was saved, but it cannot be undone by an assistant', error));
  }
}
