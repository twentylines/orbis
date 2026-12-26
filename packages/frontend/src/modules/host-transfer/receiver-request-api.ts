import { checked, safeCount as count, uuidV4 as id } from '@/lib/checked';
import { readBoundedJson, requestJson } from '@/lib/dashboard-json';
import { UUID_V4 } from '@/lib/identifiers';
import { type } from 'arktype';
import type { BackupCredentials } from '../system-backups/backup-api';
import { RestoreRequestApiError } from './receiver-request-poll';

export { RestoreRequestApiError };

const size = type(count).or('null');
const encryption = "'source-account-password' | 'separate-passphrase'" as const;
const digits = /^\d{6}$/;
const exportProgress = { '+': 'reject', stage: 'string <= 64', completedBytes: count, totalBytes: size } as const;
export const incomingRestoreSchema = type({
  '+': 'reject',
  version: '2',
  id,
  digits,
  status: "'awaiting-approval' | 'approving' | 'exporting' | 'ready' | 'sending' | 'complete' | 'rejected' | 'cancelled' | 'expired' | 'failed'",
  expiresAt: 'number > 0',
  totalBytes: size,
  completedBytes: count,
  message: 'string <= 1024',
  'encryption?': encryption,
  'exportProgress?': exportProgress,
}).narrow(
  (value) =>
    !['ready', 'sending', 'complete'].includes(value.status) ||
    (value.totalBytes !== null && value.totalBytes >= 52 && value.totalBytes <= 1024 ** 4 && value.encryption !== undefined),
);
export const outgoingRestoreSchema = type({
  '+': 'reject',
  version: '2',
  id,
  importId: id,
  sourceOrigin: 'string <= 2048',
  digits,
  status: "'awaiting-source-approval' | 'source-exporting' | 'receiving' | 'complete' | 'rejected' | 'cancelled' | 'expired' | 'failed'",
  expiresAt: 'number > 0',
  totalBytes: size,
  completedBytes: count,
  message: 'string <= 1024',
  requiresReview: 'true',
  'encryption?': encryption,
  'exportProgress?': exportProgress,
}).narrow(
  (value) =>
    (!['receiving', 'complete'].includes(value.status) ||
      (value.totalBytes !== null && value.totalBytes >= 52 && value.totalBytes <= 1024 ** 4 && value.encryption !== undefined)) &&
    (value.status !== 'complete' || value.completedBytes === value.totalBytes),
);
export const restoreRequestsSchema = type({
  '+': 'reject',
  version: '2',
  incoming: incomingRestoreSchema.array().atMostLength(16),
  outgoing: outgoingRestoreSchema.array().atMostLength(16),
});
export type IncomingRestoreRequest = typeof incomingRestoreSchema.infer;
export type OutgoingRestoreRequest = typeof outgoingRestoreSchema.infer;
export type RestoreRequests = typeof restoreRequestsSchema.infer;
export const restoreRequestStopped = new Set(['complete', 'rejected', 'cancelled', 'expired', 'failed']);

export class RestoreRequestScope {
  private generation = 0;
  begin() {
    return this.generation;
  }
  invalidate() {
    this.generation++;
  }
  current(generation: number) {
    return generation === this.generation;
  }
}
/** The address of the other server as a person types it, such as 192.168.1.30. */
export function sourceOrigin(value: string) {
  const typed = value.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(typed) ? typed : `http://${typed}`);
  } catch {
    throw new Error('Type the address of the other server, such as 192.168.1.30.');
  }
  if (
    typed.length > 2048 ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Type only the address of the other server, such as 192.168.1.30.');
  return url.origin;
}
export function restoreRequestEndpoint(path = '') {
  if (path === '') return '/api/system-backups/transfers/requests';
  const match = /^\/(incoming|outgoing)\/([^/]+)\/(approve|reject|cancel)$/.exec(path);
  if (!match?.[2] || !UUID_V4.test(match[2]) || (match[1] === 'outgoing' && match[3] !== 'cancel'))
    throw new Error('Invalid restore request action.');
  return `/api/system-backups/transfers/requests${path}`;
}
const parse = <T>(schema: (value: unknown) => T | type.errors, value: unknown) =>
  checked(schema, value, 'The answer could not be checked. Try again.');
const request = (path: string, body?: object, signal?: AbortSignal) =>
  requestJson(restoreRequestEndpoint(path), {
    body,
    signal,
    timeout: 30_000,
    limit: 128 * 1024,
    unreadable: 'The answer could not be read. Try again.',
    // The fixed guidance covers a proxy and a malformed reason.
    refused: async (response) => new RestoreRequestApiError(response.status, await readBoundedJson(response, 8192).catch(() => undefined)),
  });
export async function readRestoreRequests(signal?: AbortSignal) {
  return parse(restoreRequestsSchema, await request('', undefined, signal));
}
export async function createRestoreRequest(origin: string, credentials: BackupCredentials, signal?: AbortSignal) {
  return parse(outgoingRestoreSchema, await request('', { sourceOrigin: sourceOrigin(origin), confirmRequest: true, ...credentials }, signal));
}
export async function approveRestoreRequest(value: IncomingRestoreRequest, credentials: BackupCredentials, signal?: AbortSignal) {
  return parse(incomingRestoreSchema, await request(`/incoming/${value.id}/approve`, { ...credentials, digits: value.digits }, signal));
}
export async function rejectRestoreRequest(id: string, credentials: BackupCredentials, signal?: AbortSignal) {
  return parse(incomingRestoreSchema, await request(`/incoming/${id}/reject`, credentials, signal));
}
export async function cancelSourceRestoreRequest(id: string, signal?: AbortSignal) {
  return parse(incomingRestoreSchema, await request(`/incoming/${id}/cancel`, {}, signal));
}
export async function cancelRestoreRequest(id: string, signal?: AbortSignal) {
  return parse(outgoingRestoreSchema, await request(`/outgoing/${id}/cancel`, {}, signal));
}

export function restoreExportStage(stage: string | undefined) {
  const labels: Record<string, string> = {
    preparing: 'Preparing backup',
    inventory: 'Checking files',
    quiescing: 'Pausing apps',
    database: 'Copying database',
    copying: 'Copying app data',
    archiving: 'Creating archive',
    encrypting: 'Encrypting archive',
    resuming: 'Resuming apps',
    complete: 'Backup ready',
  };
  return labels[stage ?? ''] ?? 'Creating encrypted backup';
}
