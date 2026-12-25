import fs from 'node:fs/promises';
import path from 'node:path';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { UUID_V4, isRecord } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import type { AssistantConversation } from '@runtipi/common/schemas/assistant';

export const maximumConversation = 1024 * 1024;
export const maximumConversations = 50;

export type SavedConversation = AssistantConversation & {
  version: 1;
  userId: number;
  /** What each open suggestion would do. Only the server ever reads this. */
  suggestions: Record<string, { tool: string; input: Record<string, unknown> }>;
};
type Settings = { version: 1; enabled: boolean; program: string | null };

const isConversation = (value: unknown): value is SavedConversation =>
  isRecord(value) &&
  value.version === 1 &&
  typeof value.id === 'string' &&
  typeof value.userId === 'number' &&
  Array.isArray(value.messages) &&
  isRecord(value.suggestions);

export class AssistantStore {
  private readonly writes = new KeyedQueue();

  constructor(private readonly state: () => string) {}

  private folder = () => path.join(this.state(), 'assistant');
  private file = (id: string) => path.join(this.folder(), `${id}.json`);

  async settings(): Promise<Settings> {
    const file = await readPrivateFile(path.join(this.state(), 'assistant.json'), { maximum: 4096 }).catch(absent);
    const saved: unknown = file ? JSON.parse(file.bytes.toString()) : null;
    if (!isRecord(saved)) return { version: 1, enabled: false, program: null };
    return { version: 1, enabled: saved.enabled === true, program: typeof saved.program === 'string' ? saved.program : null };
  }

  change(edit: Partial<Omit<Settings, 'version'>>) {
    return this.writes.run('settings', async () => {
      const next = { ...(await this.settings()), ...edit };
      await writePrivateFile(path.join(this.state(), 'assistant.json'), JSON.stringify(next));
    });
  }

  /** Waits for a write in progress, because a file that is just being replaced counts as unsafe to read. */
  read(id: string, userId: number): Promise<SavedConversation | null> {
    if (!UUID_V4.test(id)) return Promise.resolve(null);
    return this.writes.run(id, async () => {
      const file = await readPrivateFile(this.file(id), { maximum: maximumConversation * 2 }).catch(absent);
      if (!file) return null;
      const saved: unknown = JSON.parse(file.bytes.toString());
      return isConversation(saved) && saved.userId === userId ? saved : null;
    });
  }

  async list(userId: number) {
    const names = await fs.readdir(this.folder()).catch((error) => absent(error) ?? []);
    const ids = names.flatMap((name) => (name.endsWith('.json') ? [name.slice(0, -5)] : []));
    const found = await Promise.all(ids.map((id) => this.read(id, userId).catch(() => null)));
    return found
      .filter((item) => item !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
  }

  save(conversation: SavedConversation) {
    return this.writes.run(conversation.id, async () => {
      await fs.mkdir(this.folder(), { recursive: true, mode: 0o700 });
      await writePrivateFile(this.file(conversation.id), JSON.stringify(conversation));
    });
  }

  remove(id: string) {
    return this.writes.run(id, () => fs.rm(this.file(id), { force: true }));
  }

  settled = (id: string) => this.writes.settled(id);
}
