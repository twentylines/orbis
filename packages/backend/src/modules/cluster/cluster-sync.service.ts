import { ThemeStoreService } from '../themes/theme-store.service';
import { categories, newer, projections, type Replica, type UpdatePreferences } from './cluster-group.schema';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { type } from 'arktype';
import { enterBackupMutation } from '@/common/backup-maintenance';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { DesktopPreferencesService, DEFAULT_DESKTOP_PREFERENCES } from '../desktop-preferences/desktop-preferences.service';
import { UnsupportedDesktopPreferencesError } from '../desktop-preferences/desktop-preferences-sync';
import { AutomaticUpdatesService } from '../host-updates/automatic-updates.service';
import { UserRepository } from '../user/user.repository';
import { ClusterStateService, type ClusterState, type ClusterPeer } from './cluster-state.service';
import type { PeerIdentity } from './cluster-wire';
import { pairingId } from './cluster-certificate';
import { ClusterSyncStore, syncResultSchema, type SyncPlan, type SyncStoreState } from './cluster-sync.store';
import {
  mergeCustomisationAppearance,
  parseSync,
  projectCustomisation,
  syncCategoryList,
  syncHash,
  syncId,
  syncPeerSchema,
  syncRevision,
  syncRevisionsSchema,
  type SyncCategory,
  type SyncChange,
  type SyncValues,
} from './cluster-sync.schema';

const receivingBody = type({ '+': 'reject', revision: 'number.integer >= 0', categories: syncCategoryList });
const planBody = type({
  '+': 'reject',
  revision: 'number.integer >= 0',
  categories: syncCategoryList,
  automatic: 'boolean',
  expected: syncRevisionsSchema,
});
const automaticBody = type({ '+': 'reject', revision: 'number.integer >= 0', automatic: 'boolean' });
const runBody = type({ '+': 'reject', revision: 'number.integer >= 0', expected: syncRevisionsSchema });
const peerStatusSchema = type({
  '+': 'reject',
  version: '1',
  hostId: syncId,
  accepted: syncCategoryList,
  revisions: syncRevisionsSchema,
  receipts: {
    '+': 'reject',
    'customisation?': { sourceRevision: syncRevision, at: 'number > 0' },
    'orbis-updates?': { sourceRevision: syncRevision, at: 'number > 0' },
    'app-updates?': { sourceRevision: syncRevision, at: 'number > 0' },
    'schedules?': { sourceRevision: syncRevision, at: 'number > 0' },
  },
});
const appliedSchema = type({ '+': 'reject', version: '1', hostId: syncId, results: syncResultSchema.array().atMostLength(4) });
type Revisions = Partial<Record<SyncCategory, string>>;
type SyncResult = typeof syncResultSchema.infer;
const outcome = (category: SyncCategory, status: SyncResult['status'], revision?: string): SyncResult => ({
  category,
  status,
  ...(revision ? { revision } : {}),
  skippedApps: 0,
});
const peerTrust = (cluster: ClusterState, peer: ClusterPeer) => syncHash({ sourceId: cluster.id, targetId: peer.id, secret: peer.secret });

@Injectable()
export class ClusterSyncService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private readonly active = new Set<string>();
  private stopped = false;
  private reported = false;
  constructor(
    private readonly membership: ClusterStateService,
    private readonly store: ClusterSyncStore,
    private readonly preferences: DesktopPreferencesService,
    private readonly automatic: AutomaticUpdatesService,
    private readonly users: UserRepository,
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
    private readonly themes?: ThemeStoreService,
  ) {}
  async onModuleInit() {
    // Reading the state withdraws the choices of accounts that a restore has replaced. Until that worked it cannot be read.
    await this.membership
      .read()
      .then(({ id }) => this.store.read(id))
      .catch(() => this.report());
    this.timer = setInterval(() => {
      void this.tick();
    }, 60_000);
    this.timer.unref();
  }
  onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
  }
  private report() {
    if (!this.reported) this.logger.warn('Cluster settings sync needs operator review. No unconfirmed action will be replayed.');
    this.reported = true;
  }
  private async operator(userId: number) {
    if ((await this.users.getUserDtoById(userId))?.operator !== true)
      throw new ForbiddenException('Choose an active local operator account for settings sync.');
  }
  private assertAvailable() {
    if (this.stopped || this.config.get('demoMode')) throw new ConflictException('Settings sync is unavailable while this server is changing.');
  }
  private async values(userId: number): Promise<SyncValues & { customisationUnsupported: boolean }> {
    await this.operator(userId);
    let unsupported = false;
    const [preferences, automatic] = await Promise.all([
      this.preferences.readSelected(userId).catch((error) => {
        if (!(error instanceof UnsupportedDesktopPreferencesError)) throw error;
        unsupported = true;
        return DEFAULT_DESKTOP_PREFERENCES;
      }),
      this.automatic.clusterSnapshot(),
    ]);
    return { customisation: projectCustomisation(preferences), ...automatic, customisationUnsupported: unsupported };
  }
  async reconcile(state: ClusterState, incoming: Replica) {
    this.assertAvailable();
    const owner = await this.users.getFirstOperator();
    if (!owner || !this.themes || state.group?.arrangement !== 'equal') throw new ForbiddenException();
    const userId = owner.id;
    const automatic = await this.automatic.equalSnapshot();
    const values = {
      ...automatic,
      theme: await this.themes.choice(userId),
      customisation: await this.preferences
        .readSelected(userId)
        .then(projectCustomisation)
        .catch(() => undefined),
    };
    const changes: Partial<UpdatePreferences> = {};
    state.replica ??= {};
    const replica = state.replica;
    for (const category of categories) {
      if (category === 'customisation' && !values.customisation) continue;
      const value = values[category];
      const hash = syncHash(value);
      const prior = replica[category];
      if (state.separate?.includes(category)) {
        // The lowest one, so what the others have counts more once this server shares it again.
        replica[category] = { counter: 0, author: state.id, hash, value };
        continue;
      }
      const local = prior?.hash === hash ? prior : { counter: (prior?.counter ?? 0) + 1, author: state.id, hash, value };
      replica[category] = local;
      const next = incoming[category];
      if (!next || !newer(next, local) || !projections[category].allows(next.value)) continue;
      try {
        let applied: unknown;
        if (syncHash(next.value) === hash) applied = value;
        else if (category === 'customisation') {
          const customisation = parseSync(projections.customisation, next.value);
          const saved = await this.preferences.updateSelected(userId, (current) => {
            if (syncHash(projectCustomisation(current)) !== hash) throw new ConflictException();
            return { ...current, ...customisation, appearance: mergeCustomisationAppearance(current.appearance, customisation.appearance) };
          });
          applied = projectCustomisation(saved);
        } else if (category === 'theme') {
          await this.themes.choose(userId, next.value, values.theme);
          applied = await this.themes.choice(userId);
        } else {
          Object.assign(changes, { [category]: next.value });
          continue;
        }
        replica[category] = { ...next, hash: syncHash(applied) };
      } catch {
        this.logger.warn(`Could not apply paired ${category}. Retrying when available.`);
      }
    }
    if (Object.keys(changes).length) {
      const saved = await this.automatic.applyEqual(changes, automatic);
      for (const key of ['app-updates', 'orbis-updates', 'schedules'] as const) {
        const next = incoming[key];
        if (changes[key] && next) replica[key] = { ...next, hash: syncHash(saved[key]) };
      }
    }
    return structuredClone(Object.fromEntries(Object.entries(replica).filter(([key]) => !state.separate?.some((own) => own === key)))) as Replica;
  }

  private token(cluster: ClusterState, stored: SyncStoreState, category: SyncCategory, value: unknown) {
    return syncHash({
      version: 1,
      hostId: cluster.id,
      adminId: cluster.admin?.id,
      account: stored.receiving.userId,
      consent: stored.receiving.revision,
      category,
      value,
    });
  }
  private receivingTrust(cluster: ClusterState) {
    return cluster.admin ? syncHash({ sourceId: cluster.admin.id, targetId: cluster.id, secret: cluster.admin.secret }) : null;
  }
  private publicPlan(plan: SyncPlan, userId: number, cluster: ClusterState, peer: ClusterPeer, revisions?: Revisions, values?: SyncValues) {
    const { sourceUserId, source: _source, expected: _expected, trustRevision, ...publicValue } = plan;
    const trustCurrent = trustRevision === peerTrust(cluster, peer);
    const status =
      !trustCurrent || (revisions && plan.categories.some((category) => plan.expected[category] !== revisions[category]))
        ? 'conflict'
        : values && sourceUserId === userId && plan.categories.some((category) => plan.source[category] !== syncHash(values[category]))
          ? 'idle'
          : plan.status;
    return {
      ...publicValue,
      usesYourAccount: sourceUserId === userId,
      status,
      trustCurrent,
    };
  }
  private send<T>(cluster: ClusterState, peer: ClusterPeer, body: object): Promise<T> {
    return this.membership.request<T>(peer.id, '/api/cluster/settings-sync/peer', body, pairingId(cluster.id, peer.id, peer.secret));
  }
  private async remoteStatus(cluster: ClusterState, peer: ClusterPeer) {
    const result = parseSync(
      peerStatusSchema,
      await this.send(cluster, peer, { version: 1, action: 'status', sourceId: cluster.id, targetId: peer.id }),
    );
    if (result.hostId !== peer.id) throw new ConflictException('The paired server identity changed.');
    return result;
  }
  private async assertReviewed(cluster: ClusterState, peer: ClusterPeer, { categories, expected }: Pick<SyncPlan, 'categories' | 'expected'>) {
    const remote = await this.remoteStatus(cluster, peer);
    if (
      categories.some((category) => !remote.accepted.includes(category) || !expected[category] || expected[category] !== remote.revisions[category])
    )
      throw new ConflictException('Receiving choices or target settings changed. Refresh and review this host.');
  }
  async status(userId: number) {
    await this.operator(userId);
    const cluster = await this.membership.read();
    const stored = await this.store.read(cluster.id);
    const receiving = {
      revision: stored.receiving.revision,
      categories: stored.receiving.trustRevision === this.receivingTrust(cluster) ? stored.receiving.categories : [],
      usesYourAccount: stored.receiving.userId === userId,
      configured: stored.receiving.userId !== null && stored.receiving.trustRevision === this.receivingTrust(cluster),
    };
    if (cluster.role !== 'admin' || cluster.group?.arrangement === 'equal')
      return { version: 1, role: cluster.role, receiving, hosts: [], source: null };
    const values = await this.values(userId);
    const hosts = await Promise.all(
      cluster.peers.map(async (peer) => {
        const plan = stored.plans.find((item) => item.hostId === peer.id);
        const remote = await this.remoteStatus(cluster, peer).catch(() => null);
        return {
          id: peer.id,
          name: peer.name,
          available: remote !== null,
          accepted: remote?.accepted ?? [],
          revisions: remote?.revisions ?? {},
          receipts: remote?.receipts ?? {},
          plan: plan ? this.publicPlan(plan, userId, cluster, peer, remote?.revisions, remote ? values : undefined) : null,
        };
      }),
    );
    return {
      version: 1,
      role: cluster.role,
      receiving,
      hosts,
      source: { orbis: values['orbis-updates'], appCount: values['app-updates'].length, time: values.schedules.time },
    };
  }
  async receiving(userId: number, raw: unknown) {
    this.assertAvailable();
    await this.operator(userId);
    const body = parseSync(receivingBody, raw);
    return this.membership.transaction(async (cluster) => {
      if (cluster.role !== 'member' || cluster.group?.arrangement === 'equal')
        throw new ForbiddenException('Receiving settings is available only on a paired member server.');
      return this.store.transaction(cluster.id, (stored) => {
        if (stored.receiving.revision !== body.revision) throw new ConflictException('Receiving choices changed. Refresh before saving.');
        stored.receiving = {
          revision: stored.receiving.revision + 1,
          userId: body.categories.length ? userId : null,
          categories: body.categories,
          trustRevision: body.categories.length ? this.receivingTrust(cluster) : null,
        };
        stored.receipts = {};
        stored.revision++;
        return { saved: true };
      });
    });
  }
  async savePlan(userId: number, hostId: string, raw: unknown) {
    this.assertAvailable();
    await this.operator(userId);
    parseSync(syncId, hostId);
    const body = parseSync(planBody, raw);
    const cluster = await this.membership.read();
    if (cluster.role !== 'admin' || cluster.group?.arrangement === 'equal')
      throw new ForbiddenException('Only the primary admin can sync settings to paired hosts.');
    const peer = cluster.peers.find((item) => item.id === hostId);
    if (!peer) throw new NotFoundException('Paired server not found.');
    if (body.automatic && body.categories.length) await this.assertReviewed(cluster, peer, body);
    await this.store.transaction(cluster.id, (stored) => {
      const previous = stored.plans.find((item) => item.hostId === hostId);
      if ((previous?.revision ?? 0) !== body.revision) throw new ConflictException('Sync choices changed. Refresh before saving.');
      const plan: SyncPlan = {
        hostId,
        sourceUserId: userId,
        trustRevision: peerTrust(cluster, peer),
        revision: body.revision + 1,
        categories: body.categories,
        automatic: body.automatic && body.categories.length > 0,
        expected: Object.fromEntries(
          body.categories.filter((category) => body.expected[category]).map((category) => [category, body.expected[category]]),
        ),
        source: {},
        status: body.categories.length ? 'idle' : 'disabled',
        lastAttemptAt: null,
        results: [],
      };
      stored.plans = [...stored.plans.filter((item) => item.hostId !== hostId && cluster.peers.some((peer) => peer.id === item.hostId)), plan];
      stored.revision++;
    });
    return { saved: true };
  }
  async setPlanAutomatic(userId: number, hostId: string, raw: unknown) {
    this.assertAvailable();
    await this.operator(userId);
    parseSync(syncId, hostId);
    const body = parseSync(automaticBody, raw);
    if (this.active.has(hostId)) throw new ConflictException('This host is already syncing settings.');
    this.active.add(hostId);
    try {
      const cluster = await this.membership.read();
      const peer = cluster.role === 'admin' && cluster.group?.arrangement !== 'equal' ? cluster.peers.find((item) => item.id === hostId) : undefined;
      if (!peer) throw new ForbiddenException('Only the primary admin can update this paired host.');
      const trust = peerTrust(cluster, peer);
      const validatePlan = (plan?: SyncPlan) => {
        if (!plan || plan.revision !== body.revision || plan.sourceUserId !== userId || plan.trustRevision !== trust || !plan.categories.length)
          throw new ConflictException('Save and review sync choices using your account before continuing.');
        return plan;
      };
      const stored = await this.store.read(cluster.id);
      const plan = validatePlan(stored.plans.find((item) => item.hostId === hostId));
      if (body.automatic && !plan.automatic) await this.assertReviewed(cluster, peer, plan);
      return await this.membership.transaction(async (current) => {
        const paired =
          current.id === cluster.id && current.role === 'admin' && current.peers.some((item) => item.id === hostId && item.secret === peer.secret);
        if (!paired) throw new ConflictException('Pairing changed. Save sync choices again.');
        return this.store.transaction(cluster.id, (latest) => {
          const currentPlan = validatePlan(latest.plans.find((item) => item.hostId === hostId));
          if (currentPlan.automatic !== body.automatic) {
            currentPlan.automatic = body.automatic;
            currentPlan.revision++;
            latest.revision++;
          }
          return { saved: true, automatic: currentPlan.automatic, revision: currentPlan.revision };
        });
      });
    } finally {
      this.active.delete(hostId);
    }
  }
  async run(userId: number, hostId: string, raw: unknown) {
    this.assertAvailable();
    await this.operator(userId);
    const body = parseSync(runBody, raw);
    const cluster = await this.membership.read();
    if (cluster.role !== 'admin' || cluster.group?.arrangement === 'equal') throw new ForbiddenException('Only the primary admin can sync settings.');
    const stored = await this.store.read(cluster.id);
    const plan = stored.plans.find((item) => item.hostId === hostId);
    if (!plan || plan.revision !== body.revision || plan.sourceUserId !== userId)
      throw new ConflictException('Save and review sync choices using your account before continuing.');
    return this.syncHost(cluster, plan, body.expected);
  }
  private async syncHost(cluster: ClusterState, plan: SyncPlan, rebase?: Revisions) {
    if (this.active.has(plan.hostId)) throw new ConflictException('This host is already syncing settings.');
    this.active.add(plan.hostId);
    let status: SyncPlan['status'] = 'unavailable';
    let results: SyncResult[] = [];
    const nextExpected = { ...plan.expected };
    const nextSource = { ...plan.source };
    try {
      this.assertAvailable();
      const current = (await this.store.read(cluster.id)).plans.find((item) => item.hostId === plan.hostId);
      if (!current || current.revision !== plan.revision || (rebase === undefined && !current.automatic))
        throw new ConflictException('Sync choices changed. Refresh before continuing.');
      if (plan.sourceUserId === null) throw new ConflictException('Save and review sync choices using your account before continuing.');
      const peer = cluster.peers.find((item) => item.id === plan.hostId);
      if (cluster.role !== 'admin' || cluster.group?.arrangement === 'equal' || !peer)
        throw new ForbiddenException('This host is no longer paired to this admin.');
      if (plan.trustRevision !== peerTrust(cluster, peer)) throw new ConflictException('Pairing changed. Save sync choices again.');
      const [remote, values] = await Promise.all([this.remoteStatus(cluster, peer), this.values(plan.sourceUserId)]);
      const changes: SyncChange[] = [];
      for (const category of plan.categories) {
        if (category === 'customisation' && values.customisationUnsupported) {
          results.push(outcome(category, 'unsupported'));
          continue;
        }
        const expected = (rebase ?? plan.expected)[category];
        const sourceRevision = syncHash(values[category]);
        if (!remote.accepted.includes(category)) {
          results.push(outcome(category, 'refused'));
          continue;
        }
        if (!expected || expected !== remote.revisions[category]) {
          results.push(outcome(category, 'conflict'));
          continue;
        }
        nextExpected[category] = expected;
        if (plan.source[category] === sourceRevision && rebase === undefined) {
          results.push(outcome(category, 'unchanged', expected));
          continue;
        }
        changes.push({ category, expectedRevision: expected, sourceRevision, value: values[category] } as SyncChange);
      }
      if (changes.length) {
        const applied = parseSync(
          appliedSchema,
          await this.send(cluster, peer, { version: 1, action: 'apply', sourceId: cluster.id, targetId: peer.id, changes }),
        );
        if (
          applied.hostId !== peer.id ||
          applied.results.length !== changes.length ||
          changes.some((change) => applied.results.filter((result) => result.category === change.category).length !== 1)
        )
          throw new BadRequestException('The peer returned an invalid sync receipt.');
        results = [...results, ...applied.results];
        for (const result of applied.results)
          if (result.status === 'applied' && result.revision) {
            nextExpected[result.category] = result.revision;
            nextSource[result.category] = syncHash(values[result.category]);
          }
      }
      status = results.every((item) => ['applied', 'unchanged'].includes(item.status))
        ? 'synced'
        : results.some((item) => ['applied', 'unchanged'].includes(item.status))
          ? 'partial'
          : 'conflict';
    } catch {
      status = 'unavailable';
    }
    try {
      await this.store.transaction(cluster.id, (stored) => {
        const current = stored.plans.find((item) => item.hostId === plan.hostId);
        if (!current || current.revision !== plan.revision) return;
        current.status = status;
        current.results = results;
        current.lastAttemptAt = Date.now();
        current.expected = nextExpected;
        current.source = nextSource;
      });
      return { hostId: plan.hostId, status, results };
    } finally {
      this.active.delete(plan.hostId);
    }
  }
  async peer(identity: Partial<PeerIdentity>, raw: unknown) {
    this.assertAvailable();
    if (!raw || typeof raw !== 'object' || (JSON.stringify(raw)?.length ?? 0) > 128 * 1024)
      throw new BadRequestException('The sync payload exceeded its limit.');
    const { pairing } = await this.membership.authorize(identity, raw as object);
    const body = parseSync(syncPeerSchema, raw);
    return this.membership.transaction(async (cluster) => {
      if (
        cluster.role !== 'member' ||
        cluster.group?.arrangement === 'equal' ||
        cluster.id !== body.targetId ||
        cluster.admin?.id !== body.sourceId ||
        pairing !== pairingId(cluster.admin.id, cluster.id, cluster.admin.secret)
      )
        throw new ForbiddenException('Settings sync is bound to the paired admin and this exact host.');
      return this.store.transaction(cluster.id, async (stored) => {
        const userId = stored.receiving.userId;
        if (!userId || stored.receiving.trustRevision !== this.receivingTrust(cluster)) {
          if (body.action === 'apply') throw new ForbiddenException('Enable receiving categories on this host first.');
          return { version: 1, hostId: cluster.id, accepted: [], revisions: {}, receipts: {} };
        }
        const values = await this.values(userId);
        const revisions = Object.fromEntries(
          stored.receiving.categories.map((category) => [category, this.token(cluster, stored, category, values[category])]),
        );
        if (body.action === 'status')
          return {
            version: 1,
            hostId: cluster.id,
            accepted: stored.receiving.categories,
            revisions,
            receipts: Object.fromEntries(
              Object.entries(stored.receipts).map(([category, item]) => [category, { sourceRevision: item?.sourceRevision, at: item?.at }]),
            ),
          };
        const results: SyncResult[] = [];
        const accepted = body.changes.filter((change) => {
          const refused =
            change.category === 'customisation' && values.customisationUnsupported
              ? 'unsupported'
              : stored.receiving.categories.includes(change.category)
                ? change.expectedRevision !== revisions[change.category] || change.sourceRevision !== syncHash(change.value)
                  ? 'conflict'
                  : null
                : 'refused';
          if (refused) results.push(outcome(change.category, refused));
          return !refused;
        });
        const customisation = accepted.find((change) => change.category === 'customisation');
        if (customisation?.category === 'customisation') {
          try {
            const expected = syncHash(values.customisation);
            const changed = await this.preferences.updateSelected(userId, (current) => {
              if (syncHash(projectCustomisation(current)) !== expected) throw new ConflictException('Customisation changed locally.');
              return {
                ...current,
                ...customisation.value,
                appearance: mergeCustomisationAppearance(current.appearance, customisation.value.appearance),
              };
            });
            values.customisation = projectCustomisation(changed);
            results.push(outcome('customisation', 'applied', this.token(cluster, stored, 'customisation', values.customisation)));
          } catch (error) {
            const unsupported = error instanceof UnsupportedDesktopPreferencesError;
            results.push(outcome('customisation', unsupported ? 'unsupported' : error instanceof ConflictException ? 'conflict' : 'failed'));
          }
        }
        const updateChanges = accepted.filter((change) => change.category !== 'customisation');
        if (updateChanges.length) {
          try {
            const changed = await this.automatic.applyClusterSettings(
              Object.fromEntries(updateChanges.map((change) => [change.category, change.value])),
              Object.fromEntries(updateChanges.map((change) => [change.category, syncHash(values[change.category])])),
            );
            for (const change of updateChanges)
              results.push({
                category: change.category,
                status: 'applied',
                revision: this.token(cluster, stored, change.category, changed.values[change.category]),
                skippedApps: changed.skippedApps,
              });
          } catch (error) {
            for (const change of updateChanges) results.push(outcome(change.category, error instanceof ConflictException ? 'conflict' : 'failed'));
          }
        }
        for (const result of results)
          if (result.status === 'applied') {
            const change = body.changes.find((change) => change.category === result.category);
            if (change) stored.receipts[result.category] = { sourceId: body.sourceId, sourceRevision: change.sourceRevision, at: Date.now() };
          }
        return { version: 1, hostId: cluster.id, results };
      });
    });
  }
  tick() {
    if (this.pending || this.stopped) return this.pending ?? Promise.resolve();
    const release = enterBackupMutation();
    if (!release) return Promise.resolve();
    this.pending = (async () => {
      this.assertAvailable();
      const cluster = await this.membership.read();
      const stored = await this.store.read(cluster.id);
      if (cluster.role !== 'admin' || cluster.group?.arrangement === 'equal') return;
      for (const plan of stored.plans)
        if (
          plan.automatic &&
          plan.categories.length &&
          cluster.peers.some((peer) => peer.id === plan.hostId) &&
          !this.active.has(plan.hostId) &&
          !this.stopped
        )
          await this.syncHost(cluster, plan);
    })()
      .then(() => {
        this.reported = false;
      })
      .catch(() => this.report())
      .finally(() => {
        release();
        this.pending = undefined;
      });
    return this.pending;
  }
}
