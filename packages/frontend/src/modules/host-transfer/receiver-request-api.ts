import { checked, safeCount as count, sha256 as fingerprint, uuidV4 as id } from '@/lib/checked';
import { readBoundedJson, requestJson } from '@/lib/dashboard-json';
import { UUID_V4 } from '@/lib/identifiers';
import { type } from 'arktype';
import type { BackupCredentials } from '../system-backups/backup-api';
import { confirmedSourceCertificate, type SourceCertificate } from './source-certificate';

const size = type(count).or('null');
const encryption = "'source-account-password' | 'separate-passphrase'" as const;
const exportProgress = { '+': 'reject', stage: 'string <= 64', completedBytes: count, totalBytes: size } as const;
export const incomingRestoreSchema = type({
  '+': 'reject',
  version: '1',
  id,
  nonce: id,
  sourceFingerprint: fingerprint,
  destinationFingerprint: fingerprint,
  status: "'awaiting-approval' | 'approving' | 'exporting' | 'ready' | 'sending' | 'complete' | 'rejected' | 'cancelled' | 'expired' | 'failed'",
  expiresAt: 'number > 0',
  totalBytes: size,
  completedBytes: count,
  'encryption?': encryption,
  'exportProgress?': exportProgress,
}).narrow(
  (value) =>
    !['ready', 'sending', 'complete'].includes(value.status) ||
    (value.totalBytes !== null && value.totalBytes >= 52 && value.totalBytes <= 1024 ** 4 && value.encryption !== undefined),
);
export const outgoingRestoreSchema = type({
  '+': 'reject',
  version: '1',
  id,
  importId: id,
  sourceOrigin: 'string <= 2048',
  sourceFingerprint: fingerprint,
  destinationFingerprint: fingerprint,
  status:
    "'awaiting-source-approval' | 'checking-approval' | 'source-exporting' | 'receiving' | 'complete' | 'rejected' | 'cancelled' | 'expired' | 'failed'",
  expiresAt: 'number > 0',
  totalBytes: size,
  completedBytes: count,
  message: 'string <= 1024',
  requiresReview: 'true',
  canStart: 'boolean',
  'encryption?': encryption,
  'exportProgress?': exportProgress,
}).narrow(
  (value) =>
    (!value.canStart || value.status === 'awaiting-source-approval') &&
    (!['receiving', 'complete'].includes(value.status) ||
      (value.totalBytes !== null && value.totalBytes >= 52 && value.totalBytes <= 1024 ** 4 && value.encryption !== undefined)) &&
    (value.status !== 'complete' || (value.completedBytes === value.totalBytes && !value.canStart)),
);
export const restoreRequestsSchema = type({
  '+': 'reject',
  version: '1',
  incoming: incomingRestoreSchema.array().atMostLength(16),
  outgoing: outgoingRestoreSchema.array().atMostLength(16),
});
export type IncomingRestoreRequest = typeof incomingRestoreSchema.infer;
export type OutgoingRestoreRequest = typeof outgoingRestoreSchema.infer;
export type RestoreRequests = typeof restoreRequestsSchema.infer;
export type RestoreEncryption = NonNullable<IncomingRestoreRequest['encryption']>;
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
export function sourceOrigin(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('Enter a complete private HTTPS source address.');
  }
  if (value.length > 2048 || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Use a private HTTPS server address without a path, credentials, query or fragment.');
  return url.origin;
}
export function restoreRequestEndpoint(path = '') {
  if (path === '') return '/api/system-backups/transfers/requests';
  const match = /^\/(incoming|outgoing)\/([^/]+)\/(approve|reject|start|cancel)$/.exec(path);
  if (!match?.[2] || !UUID_V4.test(match[2]) || (match[1] === 'incoming' ? match[3] === 'start' : !['start', 'cancel'].includes(match[3] ?? '')))
    throw new Error('Invalid restore request action.');
  return `/api/system-backups/transfers/requests${path}`;
}
const refusals: Record<string, string> = {
  AUTH_ERROR_INVALID_PASSWORD: 'The account password was not accepted. Enter it again.',
  AUTH_ERROR_TOTP_INVALID_CODE: 'The authentication code was not accepted. Enter a current code.',
};
const guidance: Record<number, string> = {
  400: 'Check the source address, password, authentication code and certificate confirmation.',
  401: 'Sign in again to continue this restore request.',
  403: 'This action requires an operator session and a verified private HTTPS source.',
  404: 'This restore request is unavailable or expired. Start a new request.',
  409: 'Check active transfers, backup recovery and source approval, then refresh status.',
  429: 'Too many attempts. Wait a minute before trying again.',
};
export class RestoreRequestApiError extends Error {
  constructor(
    public readonly status: number,
    reason?: unknown,
  ) {
    const message = reason && typeof reason === 'object' && 'message' in reason ? reason.message : undefined;
    super(
      (typeof message === 'string' && refusals[message]) ||
        (guidance[status] ?? 'The source could not be reached. Check its private HTTPS address, certificate trust and Orbis version.'),
    );
  }
}
const parse = <T>(schema: (value: unknown) => T | type.errors, value: unknown) =>
  checked(schema, value, 'The restore request response could not be verified. Refresh status.');
const request = (path: string, body?: object, signal?: AbortSignal) =>
  requestJson(restoreRequestEndpoint(path), {
    body,
    signal,
    timeout: 30_000,
    limit: 128 * 1024,
    unreadable: 'The restore request response could not be read. Refresh status.',
    // The fixed guidance covers a proxy and a malformed reason.
    refused: async (response) => new RestoreRequestApiError(response.status, await readBoundedJson(response, 8192).catch(() => undefined)),
  });
export async function readRestoreRequests(signal?: AbortSignal) {
  return parse(restoreRequestsSchema, await request('', undefined, signal));
}
export async function createRestoreRequest(
  origin: string,
  credentials: BackupCredentials,
  certificate: SourceCertificate | null,
  signal?: AbortSignal,
) {
  return parse(
    outgoingRestoreSchema,
    await request(
      '',
      { sourceOrigin: sourceOrigin(origin), confirmRequest: true, ...credentials, ...confirmedSourceCertificate(certificate) },
      signal,
    ),
  );
}
export async function approveRestoreRequest(
  value: IncomingRestoreRequest,
  credentials: BackupCredentials,
  encryption: RestoreEncryption,
  passphrase: string | undefined,
  signal?: AbortSignal,
) {
  if (encryption === 'source-account-password' && passphrase !== undefined) throw new Error('Choose one backup encryption method.');
  return parse(
    incomingRestoreSchema,
    await request(
      `/incoming/${value.id}/approve`,
      {
        ...credentials,
        destinationFingerprint: value.destinationFingerprint,
        encryption,
        ...(encryption === 'separate-passphrase' ? { passphrase } : {}),
      },
      signal,
    ),
  );
}
export async function rejectRestoreRequest(id: string, credentials: BackupCredentials, signal?: AbortSignal) {
  return parse(incomingRestoreSchema, await request(`/incoming/${id}/reject`, credentials, signal));
}
export async function cancelSourceRestoreRequest(id: string, signal?: AbortSignal) {
  return parse(incomingRestoreSchema, await request(`/incoming/${id}/cancel`, {}, signal));
}
export async function startRestoreRequest(value: OutgoingRestoreRequest, signal?: AbortSignal) {
  return parse(
    outgoingRestoreSchema,
    await request(`/outgoing/${value.id}/start`, { sourceFingerprint: value.sourceFingerprint, confirmReceive: true }, signal),
  );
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
