import { exists, isPrivateDirectory, readPrivateFile, isMissing } from '@/common/read-private-file';
import { syncDirectory } from '@/common/sync-directory';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ConflictException, Injectable } from '@nestjs/common';
import { type } from 'arktype';
import { ConfigurationService } from '@/core/config/configuration.service';
import { syncCategoryList, syncCategorySchema, syncId, syncRevision, syncRevisionsSchema } from './cluster-sync.schema';
import { writePrivateFile } from '@/common/write-private-file';

export const syncResultSchema = type({
  '+': 'reject',
  category: syncCategorySchema,
  status: "'applied' | 'unchanged' | 'conflict' | 'refused' | 'failed' | 'unsupported'",
  'revision?': syncRevision,
  skippedApps: 'number.integer >= 0 & number <= 256',
});
export const syncPlanSchema = type({
  '+': 'reject',
  hostId: syncId,
  sourceUserId: 'number.integer > 0 | null',
  trustRevision: syncRevision.or('null'),
  revision: 'number.integer >= 0',
  categories: syncCategoryList,
  automatic: 'boolean',
  expected: syncRevisionsSchema,
  source: syncRevisionsSchema,
  status: "'idle' | 'synced' | 'conflict' | 'partial' | 'unavailable' | 'disabled'",
  lastAttemptAt: 'number >= 0 | null',
  results: syncResultSchema.array().atMostLength(4),
}).narrow((plan) => (plan.sourceUserId === null) === (plan.trustRevision === null) && (plan.sourceUserId !== null || !plan.automatic));
const receipt = type({ '+': 'reject', sourceId: syncId, sourceRevision: syncRevision, at: 'number > 0' });
const stored = type({
  '+': 'reject',
  version: '1',
  hostId: syncId,
  revision: 'number.integer >= 0',
  receiving: {
    '+': 'reject',
    revision: 'number.integer >= 0',
    userId: 'number.integer > 0 | null',
    categories: syncCategoryList,
    trustRevision: syncRevision.or('null'),
  },
  plans: syncPlanSchema.array().atMostLength(12),
  receipts: { '+': 'reject', 'customisation?': receipt, 'orbis-updates?': receipt, 'app-updates?': receipt, 'schedules?': receipt },
});
export type SyncPlan = typeof syncPlanSchema.infer;
export type SyncStoreState = typeof stored.infer;

@Injectable()
export class ClusterSyncStore {
  private queue: Promise<unknown> = Promise.resolve();
  private cached?: SyncStoreState;
  constructor(private readonly config: ConfigurationService) {}
  private directory() {
    return path.join(this.config.get('directories').dataDir, 'state', 'cluster-sync');
  }
  private async load(hostId: string): Promise<SyncStoreState> {
    const file = path.join(this.directory(), 'settings.json');
    try {
      if (!isPrivateDirectory(await fs.lstat(this.directory()))) throw new Error('Unsafe sync directory');
      const { bytes } = await readPrivateFile(file, { maximum: 128 * 1024 });
      const result = stored(JSON.parse(bytes.toString()));
      if (result instanceof type.errors || result.hostId !== hostId) throw new Error('Invalid sync state');
      return result;
    } catch (error) {
      if (isMissing(error))
        return {
          version: 1,
          hostId,
          revision: 0,
          receiving: { revision: 0, userId: null, categories: [], trustRevision: null },
          plans: [],
          receipts: {},
        };
      throw new ConflictException('Settings sync storage needs local operator review. No settings were sent.');
    }
  }
  /** A restore of the server can bring other accounts. Its marker stays until every choice that an account made is withdrawn for good. */
  private async withoutReplacedAccounts(state: SyncStoreState): Promise<SyncStoreState> {
    const marker = path.join(path.dirname(this.directory()), 'accounts-replaced');
    try {
      if (!(await exists(marker))) return state;
      const revoked: SyncStoreState = {
        ...state,
        revision: state.revision + 1,
        receiving: { revision: state.receiving.revision + 1, userId: null, categories: [], trustRevision: null },
        receipts: {},
        plans: state.plans.map(({ hostId, revision, categories }) => ({
          hostId,
          categories,
          revision: revision + 1,
          sourceUserId: null,
          trustRevision: null,
          automatic: false,
          expected: {},
          source: {},
          status: 'disabled',
          lastAttemptAt: null,
          results: [],
        })),
      };
      if (state.revision) await this.save(revoked);
      await fs.rm(marker);
      await syncDirectory(path.dirname(marker));
      return state.revision ? revoked : state;
    } catch {
      throw new ConflictException('Settings sync stays off until the choices of the accounts before the restore are withdrawn.');
    }
  }
  private async save(state: SyncStoreState) {
    const validated = stored(state);
    if (validated instanceof type.errors) throw new ConflictException('Settings sync state could not be saved safely.');
    await fs.mkdir(this.directory(), { recursive: true, mode: 0o700 });
    if (!isPrivateDirectory(await fs.lstat(this.directory()))) throw new ConflictException('Settings sync storage needs local operator review.');
    await writePrivateFile(path.join(this.directory(), 'settings.json'), `${JSON.stringify(state)}\n`);
    this.cached = structuredClone(state);
  }
  transaction<T>(hostId: string, operation: (state: SyncStoreState) => Promise<T> | T): Promise<T> {
    const pending = this.queue
      .catch(() => undefined)
      .then(async () => {
        const current = await this.withoutReplacedAccounts(this.cached ?? (await this.load(hostId)));
        if (current.hostId !== hostId) throw new ConflictException('Server identity changed. Review local settings sync configuration.');
        const state = structuredClone(current);
        const result = await operation(state);
        if (JSON.stringify(state) === JSON.stringify(current)) {
          this.cached = current;
          return result;
        }
        await this.save(state);
        return result;
      });
    this.queue = pending;
    return pending;
  }
  read(hostId: string) {
    return this.transaction(hostId, (state) => structuredClone(state));
  }
}
