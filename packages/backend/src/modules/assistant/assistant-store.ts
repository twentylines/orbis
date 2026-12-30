import { Secrets } from './assistant-secrets';
import type { EncryptionService } from '@/core/encryption/encryption.service';
import type { AssistantMode } from '@runtipi/common/schemas/assistant';
import fs from 'node:fs/promises';
import path from 'node:path';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { SHA256, UUID_V4, isRecord } from '@/common/values';
import { syncDirectory } from '@/common/sync-directory';
import { writePrivateFile } from '@/common/write-private-file';
import type { Plan } from '../agent-access/agent-effects';
import type { AssistantChoice, AssistantFavourite, AssistantConversation } from '@runtipi/common/schemas/assistant';

export const maximumConversation = 8 * 1024 * 1024;
export const maximumConversations = 50;

export type Suggestion = {
  /** Web addresses named by the assistant, not by the person. A file it has read could name one to carry data out. */
  sites?: string[];
  filePeer?: { id: string; name: string; pairing: string; ask: boolean };
  tool: string;
  input: Record<string, unknown>;
  plan: Plan;
  era: string;
  stage?: 'approved' | 'dispatching' | 'task' | 'review' | 'resume';
  task?: string;
  stop?: boolean;
  personal?: boolean;
  interruptsDns?: boolean;
  transfer?: boolean;
  automatic?: boolean;
  remote?: {
    requiresConfirmation?: boolean;
    id: string;
    pairing: string;
    binding?: string;
    digest?: string;
    access: import('@runtipi/common/schemas/cluster').AssistantFrom;
  };
  review?: Plan['effects'];
};
export type SavedConversation = AssistantConversation & {
  version: 1;
  userId: number;
  memory?: { through: string; text: string };
  queuedChoices?: Record<string, AssistantChoice>;
  always?: string[];
  fullAt?: number;
  unattendedAt?: number;
  secrets?: Secrets;
  suggestions: Record<string, Suggestion>;
};
/** The installation that a person allowed, down to the exact file. */
export type ChosenProgram = { id: string; sha256: string; ready?: boolean };
/** Without a speed the field is absent, because choices are compared as a whole. */
export const asChoice = ({ program, model, effort, speed }: AssistantChoice): AssistantChoice => ({
  program,
  model,
  effort,
  ...(speed && { speed }),
});
type Preferences = {
  rootAt?: number;
  windows?: Record<string, number>;
  choice?: AssistantChoice;
  preferred?: AssistantChoice;
  favourites: AssistantFavourite[];
  mode?: AssistantMode;
  fullAt?: number;
  unattendedAt?: number;
};
type Settings = {
  version: 1;
  /** New each time it is switched on, and gone when it is off. A suggestion counts only in its own era. */
  era: string | null;
  program: string | null;
  chosen: Record<string, ChosenProgram>;
};

const isConversation = (value: unknown): value is SavedConversation =>
  isRecord(value) &&
  value.version === 1 &&
  typeof value.id === 'string' &&
  typeof value.userId === 'number' &&
  Array.isArray(value.messages) &&
  isRecord(value.suggestions);

/** Settings that cannot be read count as off, so they can be made again. */
const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export class AssistantStore {
  private readonly writes = new KeyedQueue();

  constructor(
    private readonly state: () => string,
    private readonly encryption: EncryptionService,
  ) {}

  private folder = () => path.join(this.state(), 'assistant');
  private file = (id: string) => path.join(this.folder(), `${id}.json`);

  /** Waits for a write in progress, because a file that is just being replaced counts as unsafe to read. */
  settings = () => this.writes.run('settings', () => this.load());

  private async load(): Promise<Settings> {
    const file = await readPrivateFile(path.join(this.state(), 'assistant.json'), { maximum: 4096 }).catch(absent);
    const saved = file ? parsed(file.bytes.toString()) : null;
    const { era, program, chosen } = isRecord(saved) ? saved : {};
    return {
      version: 1,
      era: typeof era === 'string' && UUID_V4.test(era) ? era : null,
      program: typeof program === 'string' ? program : null,
      chosen: Object.fromEntries(
        Object.entries(isRecord(chosen) ? chosen : {}).flatMap(([kind, one]) =>
          isRecord(one) && typeof one.id === 'string' && typeof one.sha256 === 'string' && SHA256.test(one.sha256)
            ? [[kind, { id: one.id, sha256: one.sha256, ready: one.ready === true }]]
            : [],
        ),
      ),
    };
  }

  change(edit: (saved: Settings) => Partial<Omit<Settings, 'version'>> | null) {
    return this.writes.run('settings', async () => {
      const saved = await this.load();
      const next = edit(saved);
      if (next) await writePrivateFile(path.join(this.state(), 'assistant.json'), JSON.stringify({ ...saved, ...next }));
    });
  }

  private resetMarker = () => path.join(this.state(), 'assistant-reset-pending');

  finishReset(clear: () => Promise<void>) {
    return this.writes.run('settings', async () => {
      const marker = this.resetMarker();
      if (!(await readPrivateFile(marker, { maximum: 32 }).catch(absent))) return;
      await clear();
      await fs.unlink(marker);
      await syncDirectory(path.dirname(marker));
    });
  }

  /** Off with nothing chosen, whatever is in the file now. */
  reset() {
    const empty: Settings = { version: 1, era: null, program: null, chosen: {} };
    return this.writes.run('settings', async () => {
      const marker = this.resetMarker();
      await writePrivateFile(marker, 'pending');
      await writePrivateFile(path.join(this.state(), 'assistant.json'), JSON.stringify(empty));
    });
  }

  preferences(userId: number, edit?: (saved: Preferences) => Preferences) {
    const id = `preferences-${userId}`;
    return this.writes.run(id, async () => {
      const file = await readPrivateFile(this.file(id), { maximum: 65536 }).catch(absent);
      const data = file ? parsed(file.bytes.toString()) : null;
      const valid = (value: unknown): value is AssistantFavourite =>
        isRecord(value) && typeof value.program === 'string' && typeof value.model === 'string';
      const choiceOf = (value: unknown) =>
        valid(value) && 'effort' in value && typeof value.effort === 'string'
          ? asChoice({ ...value, effort: value.effort, speed: 'speed' in value && typeof value.speed === 'string' ? value.speed : undefined })
          : undefined;
      const choice = isRecord(data) ? choiceOf(data.choice) : undefined;
      const preferred = isRecord(data) ? choiceOf(data.preferred) : undefined;
      const favourites = isRecord(data) && Array.isArray(data.favourites) ? data.favourites.filter(valid) : [];
      const mode = isRecord(data) && (data.mode === 'auto' || data.mode === 'full' || data.mode === 'unattended') ? data.mode : 'ask';
      const unattendedAt = isRecord(data) && typeof data.unattendedAt === 'number' ? data.unattendedAt : undefined;
      const fullAt = isRecord(data) && typeof data.fullAt === 'number' ? data.fullAt : undefined;
      const windows = isRecord(data) && isRecord(data.windows) ? (data.windows as Record<string, number>) : undefined;
      const rootAt = isRecord(data) && typeof data.rootAt === 'number' ? data.rootAt : undefined;
      const saved: Preferences = {
        rootAt,
        windows,
        ...(choice && { choice }),
        ...(preferred && { preferred }),
        favourites,
        mode,
        fullAt,
        unattendedAt,
      };
      if (!edit) return saved;
      const next = edit(saved);
      const text = JSON.stringify(next);
      if (text === file?.bytes.toString()) return next;
      await fs.mkdir(this.folder(), { recursive: true, mode: 0o700 });
      await writePrivateFile(this.file(id), text);
      return next;
    });
  }

  read(id: string, userId: number, withSecrets = true): Promise<SavedConversation | null> {
    if (!UUID_V4.test(id)) return Promise.resolve(null);
    return this.writes.run(id, async () => {
      const file = await readPrivateFile(this.file(id), { maximum: maximumConversation * 2 }).catch(absent);
      if (!file) return null;
      const saved: unknown = JSON.parse(file.bytes.toString());
      if (!isConversation(saved) || saved.id !== id || saved.userId !== userId) return null;
      if (!withSecrets) return saved;
      const privateFile = await readPrivateFile(`${this.file(id)}.private`, { maximum: 12 * 1024 * 1024 }).catch(absent);
      saved.secrets = new Secrets(privateFile ? this.encryption.decrypt(privateFile.bytes.toString(), `assistant:${userId}:${id}`) : undefined);
      saved.secrets.retain(file.bytes.toString());
      return saved;
    });
  }

  private async saved() {
    const names = await fs.readdir(this.folder()).catch((error) => absent(error) ?? []);
    const conversations: SavedConversation[] = [];
    for (const name of names) {
      const id = name.slice(0, -5);
      if (!name.endsWith('.json') || !UUID_V4.test(id)) continue;
      const file = await readPrivateFile(this.file(id), { maximum: maximumConversation * 2 }).catch(() => null);
      const saved = file && parsed(file.bytes.toString());
      if (isConversation(saved) && saved.id === id && Object.keys(saved.suggestions).length) conversations.push(saved);
    }
    return conversations;
  }
  /** Conversations with work that goes on without the person. */
  pending = async () => (await this.saved()).filter(({ suggestions }) => Object.values(suggestions).some((one) => one.stage));
  /** Conversations that wait for an answer of the person. */
  waiting = async () =>
    (await this.saved()).filter(({ suggestions }) => Object.values(suggestions).some((one) => !one.stage || one.stage === 'review'));

  async list(userId: number, skipUpTo = 0) {
    const names = await fs.readdir(this.folder()).catch((error) => absent(error) ?? []);
    const ids = names.flatMap((name) => (name.endsWith('.json') && UUID_V4.test(name.slice(0, -5)) ? [name.slice(0, -5)] : []));
    if (ids.length <= skipUpTo) return [];
    const found = await Promise.all(ids.map((id) => this.read(id, userId, false).catch(() => null)));
    return found
      .filter((item) => item !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
  }

  save(conversation: SavedConversation) {
    return this.writes.run(conversation.id, async () => {
      await fs.mkdir(this.folder(), { recursive: true, mode: 0o700 });
      const { secrets, ...data } = conversation;
      const text = JSON.stringify(data);
      secrets?.retain(text);
      if (secrets?.dirty) {
        const encrypted = this.encryption.encrypt(secrets.serialize(), `assistant:${conversation.userId}:${conversation.id}`);
        secrets.dirty = false;
        try {
          await writePrivateFile(`${this.file(conversation.id)}.private`, encrypted);
        } catch (error) {
          secrets.dirty = true;
          throw error;
        }
      }
      await writePrivateFile(this.file(conversation.id), text);
    });
  }

  remove(id: string) {
    return this.writes.run(id, async () => {
      await fs.rm(`${this.file(id)}.private`, { force: true });
      await fs.rm(this.file(id), { force: true });
    });
  }

  settled = (id: string) => this.writes.settled(id);
}
