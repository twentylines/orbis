import fs from 'node:fs/promises';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { isRecord, sameJson } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';

export type LookStep = { at: number; now: string[]; undo: { tool: string; arguments: Record<string, unknown> } };
const maximumSteps = 10;
const maximumBytes = 128 * 1024;

/** The calls that take back what an assistant changed about the look, so that it can still do it in another conversation. */
@Injectable()
export class LookHistory {
  private readonly writes = new KeyedQueue<number>();
  constructor(
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  private file(userId: number) {
    return path.join(this.config.get('directories').dataDir, 'state', 'desktop', `${userId}.undo.json`);
  }
  private async load(userId: number): Promise<LookStep[]> {
    try {
      const found = await readPrivateFile(this.file(userId), { maximum: maximumBytes }).catch(absent);
      const saved: unknown = JSON.parse(found?.bytes.toString() ?? '[]');
      return Array.isArray(saved) ? saved : [];
    } catch {
      return [];
    }
  }

  last(userId: number) {
    return this.writes.run(userId, async () => (await this.load(userId)).at(-1));
  }

  /** Taking the last step back removes it, so that the one before comes next. */
  async keep(userId: number, input: Record<string, unknown>, result: unknown) {
    if (!isRecord(result) || !isRecord(result.undo) || result.undo.tool !== 'save_desktop_preferences') return;
    const undo = result.undo as LookStep['undo'];
    await this.writes
      .run(userId, async () => {
        const steps = await this.load(userId);
        if (sameJson(steps.at(-1)?.undo.arguments, input)) steps.pop();
        else steps.push({ at: Date.now(), now: (Array.isArray(result.now) ? result.now : []).map(String).slice(0, 3), undo });
        await fs.mkdir(path.dirname(this.file(userId)), { recursive: true, mode: 0o700 });
        await writePrivateFile(this.file(userId), JSON.stringify(steps.slice(-maximumSteps)));
      })
      .catch((error) => this.logger.error('A change of the look was saved, but only this conversation can take it back', error));
  }
}
