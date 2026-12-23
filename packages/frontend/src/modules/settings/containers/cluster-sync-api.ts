import { checked, sha256 as hash, uuidV4 as uuid } from '@/lib/checked';
import { requestJson } from '@/lib/dashboard-json';
import { type } from 'arktype';

export const syncCategoryNames = {
  customisation: 'Customisation',
  'orbis-updates': 'Orbis updates',
  'app-updates': 'App updates',
  schedules: 'App schedules',
} as const;
export type SyncCategory = keyof typeof syncCategoryNames;
export const syncCategoryKeys = Object.keys(syncCategoryNames) as SyncCategory[];
const category = type.enumerated('customisation', 'orbis-updates', 'app-updates', 'schedules');
const categories = category
  .array()
  .atMostLength(4)
  .narrow((items) => new Set(items).size === items.length);
const revisions = type({ '+': 'reject', 'customisation?': hash, 'orbis-updates?': hash, 'app-updates?': hash, 'schedules?': hash });
const result = type({
  '+': 'reject',
  category,
  status: "'applied' | 'unchanged' | 'conflict' | 'refused' | 'failed' | 'unsupported'",
  'revision?': hash,
  skippedApps: 'number.integer >= 0 & number <= 256',
});
const status = "'idle' | 'synced' | 'conflict' | 'partial' | 'unavailable' | 'disabled'";
const plan = type({
  '+': 'reject',
  hostId: uuid,
  revision: 'number.integer >= 0',
  categories,
  automatic: 'boolean',
  status,
  lastAttemptAt: 'number >= 0 | null',
  results: result.array().atMostLength(4),
  usesYourAccount: 'boolean',
  trustCurrent: 'boolean',
});
const receipt = type({ '+': 'reject', sourceRevision: hash, at: 'number > 0' });
const host = type({
  '+': 'reject',
  id: uuid,
  name: 'string <= 64',
  available: 'boolean',
  accepted: categories,
  revisions,
  receipts: { '+': 'reject', 'customisation?': receipt, 'orbis-updates?': receipt, 'app-updates?': receipt, 'schedules?': receipt },
  plan: plan.or('null'),
});
export const clusterSyncSchema = type({
  '+': 'reject',
  version: '1',
  role: "'standalone' | 'admin' | 'member'",
  receiving: { '+': 'reject', revision: 'number.integer >= 0', categories, usesYourAccount: 'boolean', configured: 'boolean' },
  hosts: host.array().atMostLength(12),
  source: type({
    '+': 'reject',
    orbis: { '+': 'reject', enabled: 'boolean', mode: "'idle' | 'scheduled'" },
    appCount: 'number.integer >= 0 & number <= 256',
    time: 'string <= 5',
  }).or('null'),
});
const runResult = type({ '+': 'reject', hostId: uuid, status, results: result.array().atMostLength(4) });
export type ClusterSyncSnapshot = typeof clusterSyncSchema.infer;
export type ClusterSyncHost = typeof host.infer;
export type SyncRevisions = typeof revisions.infer;
export const clusterSyncKey = (userId: number | undefined) => ['cluster-settings-sync', userId] as const;

const guidance: Record<number, string> = {
  401: 'Sign in again to manage settings sync.',
  403: 'Use an operator session on the correct primary or receiving server.',
  404: 'Settings sync is unavailable on this paired server. Update both servers before trying again.',
  409: 'Settings or receiving choices changed. Refresh, review this host and save or sync again.',
  429: 'Too many requests. Wait a minute before retrying.',
};
export class ClusterSyncError extends Error {
  constructor(public readonly status: number) {
    super(guidance[status] ?? 'Settings sync did not finish. Refresh status and check the paired server connection.');
  }
}
const parse = <T>(schema: (value: unknown) => T | type.errors, value: unknown) =>
  checked(schema, value, 'The settings sync response could not be verified. Refresh both servers.');
export function syncEndpoint(path: string) {
  if (path === '' || path === '/receiving') return `/api/cluster/settings-sync${path}`;
  const matched = /^\/plans\/([^/]+)(\/(?:run|automatic))?$/.exec(path);
  if (!matched?.[1] || !uuid.allows(matched[1])) throw new Error('Choose one paired server for settings sync.');
  return `/api/cluster/settings-sync${path}`;
}
const request = async (path: string, method: 'GET' | 'PUT' | 'POST', body?: unknown, signal?: AbortSignal) =>
  requestJson(syncEndpoint(path), {
    method,
    body,
    signal,
    refused: ({ status }) => new ClusterSyncError(status),
    unreadable: 'Settings sync returned an unreadable response. Refresh status before retrying.',
  });
export async function readClusterSync(signal?: AbortSignal) {
  return parse(clusterSyncSchema, await request('', 'GET', undefined, signal));
}
export async function saveReceiving(revision: number, selected: SyncCategory[], signal?: AbortSignal) {
  parse(categories, selected);
  return parse(type({ '+': 'reject', saved: 'true' }), await request('/receiving', 'PUT', { revision, categories: selected }, signal));
}
export async function saveClusterSync(host: ClusterSyncHost, selected: SyncCategory[], automatic: boolean, signal?: AbortSignal) {
  parse(categories, selected);
  return parse(
    type({ '+': 'reject', saved: 'true' }),
    await request(
      `/plans/${host.id}`,
      'PUT',
      { revision: host.plan?.revision ?? 0, categories: selected, automatic, expected: host.revisions },
      signal,
    ),
  );
}
export async function saveClusterAutomatic(host: ClusterSyncHost, automatic: boolean, signal: AbortSignal) {
  if (!host.plan?.usesYourAccount || !host.plan.trustCurrent || !host.plan.categories.length)
    throw new Error('Save and review this host’s sync choices using your account first.');
  const saved = parse(
    type({ '+': 'reject', saved: 'true', automatic: 'boolean', revision: 'number.integer >= 0' }),
    await request(`/plans/${host.id}/automatic`, 'PUT', { revision: host.plan.revision, automatic }, signal),
  );
  const expectedRevision = host.plan.revision + Number(host.plan.automatic !== automatic);
  if (saved.automatic !== automatic || saved.revision !== expectedRevision) throw new Error('Settings sync did not confirm the policy.');
  return saved;
}
export async function runClusterSync(host: ClusterSyncHost, signal?: AbortSignal) {
  if (!host.plan || !host.plan.usesYourAccount || !host.plan.trustCurrent)
    throw new Error('Save and review this host’s sync choices using your account first.');
  return parse(runResult, await request(`/plans/${host.id}/run`, 'POST', { revision: host.plan.revision, expected: host.revisions }, signal));
}
