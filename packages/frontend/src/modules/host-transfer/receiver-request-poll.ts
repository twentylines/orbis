import { readBoundedJson, requestJson } from '@/lib/dashboard-json';
import { UUID_V4 } from '@/lib/identifiers';
import type { IncomingRestoreRequest, OutgoingRestoreRequest, RestoreRequests } from './receiver-request-api';

const INCOMING_STATUS = new Set([
  'awaiting-approval',
  'approving',
  'exporting',
  'ready',
  'sending',
  'complete',
  'rejected',
  'cancelled',
  'expired',
  'failed',
]);
const OUTGOING_STATUS = new Set([
  'awaiting-source-approval',
  'source-exporting',
  'receiving',
  'complete',
  'rejected',
  'cancelled',
  'expired',
  'failed',
]);
const INCOMING_KEYS = new Set([
  'version',
  'id',
  'digits',
  'status',
  'expiresAt',
  'totalBytes',
  'completedBytes',
  'message',
  'encryption',
  'exportProgress',
]);
const OUTGOING_KEYS = new Set([
  'version',
  'id',
  'importId',
  'sourceOrigin',
  'digits',
  'status',
  'expiresAt',
  'totalBytes',
  'completedBytes',
  'message',
  'requiresReview',
  'encryption',
  'exportProgress',
]);
const PROGRESS_KEYS = new Set(['stage', 'completedBytes', 'totalBytes']);

const DIGITS = /^\d{6}$/;
const isDigits = (v: unknown) => typeof v === 'string' && DIGITS.test(v);
const isMessage = (v: unknown) => typeof v === 'string' && v.length <= 1024;

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isSafeCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 9007199254740991;
const isSize = (v: unknown): v is number | null => v === null || isSafeCount(v);
const isEncryption = (v: unknown) => v === 'source-account-password' || v === 'separate-passphrase';
const opt = (obj: Record<string, unknown>, key: string, check: (v: unknown) => boolean) => !Object.hasOwn(obj, key) || check(obj[key]);
const isProgress = (v: unknown) =>
  isRecord(v) &&
  Object.keys(v).every((k) => PROGRESS_KEYS.has(k)) &&
  typeof v.stage === 'string' &&
  v.stage.length <= 64 &&
  isSafeCount(v.completedBytes) &&
  isSize(v.totalBytes);

function isIncoming(v: unknown): v is IncomingRestoreRequest {
  if (!isRecord(v) || !Object.keys(v).every((k) => INCOMING_KEYS.has(k))) return false;
  if (
    v.version !== 2 ||
    typeof v.id !== 'string' ||
    !UUID_V4.test(v.id) ||
    !isDigits(v.digits) ||
    !isMessage(v.message) ||
    typeof v.status !== 'string' ||
    !INCOMING_STATUS.has(v.status) ||
    typeof v.expiresAt !== 'number' ||
    v.expiresAt <= 0 ||
    !isSize(v.totalBytes) ||
    !isSafeCount(v.completedBytes) ||
    !opt(v, 'encryption', isEncryption) ||
    !opt(v, 'exportProgress', isProgress)
  )
    return false;
  return (
    !['ready', 'sending', 'complete'].includes(v.status) ||
    (v.totalBytes !== null && v.totalBytes >= 52 && v.totalBytes <= 1024 ** 4 && v.encryption !== undefined)
  );
}

function isOutgoing(v: unknown): v is OutgoingRestoreRequest {
  if (!isRecord(v) || !Object.keys(v).every((k) => OUTGOING_KEYS.has(k))) return false;
  if (
    v.version !== 2 ||
    typeof v.id !== 'string' ||
    !UUID_V4.test(v.id) ||
    typeof v.importId !== 'string' ||
    !UUID_V4.test(v.importId) ||
    typeof v.sourceOrigin !== 'string' ||
    v.sourceOrigin.length > 2048 ||
    !isDigits(v.digits) ||
    typeof v.status !== 'string' ||
    !OUTGOING_STATUS.has(v.status) ||
    typeof v.expiresAt !== 'number' ||
    v.expiresAt <= 0 ||
    !isSize(v.totalBytes) ||
    !isSafeCount(v.completedBytes) ||
    !isMessage(v.message) ||
    v.requiresReview !== true ||
    !opt(v, 'encryption', isEncryption) ||
    !opt(v, 'exportProgress', isProgress)
  )
    return false;
  return (
    (!['receiving', 'complete'].includes(v.status) ||
      (v.totalBytes !== null && v.totalBytes >= 52 && v.totalBytes <= 1024 ** 4 && v.encryption !== undefined)) &&
    (v.status !== 'complete' || v.completedBytes === v.totalBytes)
  );
}

export function isRestoreRequests(v: unknown): v is RestoreRequests {
  if (!isRecord(v)) return false;
  const keys = Object.keys(v);
  if (keys.length !== 3 || !Object.hasOwn(v, 'version') || !Object.hasOwn(v, 'incoming') || !Object.hasOwn(v, 'outgoing') || v.version !== 2)
    return false;
  return (
    Array.isArray(v.incoming) &&
    v.incoming.length <= 16 &&
    v.incoming.every(isIncoming) &&
    Array.isArray(v.outgoing) &&
    v.outgoing.length <= 16 &&
    v.outgoing.every(isOutgoing)
  );
}

const refusals: Record<string, string> = {
  AUTH_ERROR_INVALID_PASSWORD: 'The account password was not accepted. Enter it again.',
  AUTH_ERROR_TOTP_INVALID_CODE: 'The authentication code was not accepted. Enter a current code.',
};
const guidance: Record<number, string> = {
  400: 'Check the address, password and authentication code.',
  401: 'Sign in again to continue.',
  403: 'Only an operator can move a server.',
  404: 'This transfer is over. Start again.',
  409: 'A backup or another transfer is still running. Try again when it is done.',
  429: 'Too many attempts. Wait a minute before trying again.',
};

export class RestoreRequestApiError extends Error {
  constructor(
    public readonly status: number,
    reason?: unknown,
  ) {
    const message = reason && typeof reason === 'object' && 'message' in reason ? reason.message : undefined;
    const said =
      typeof message === 'string' && message.length <= 1024 ? (refusals[message] ?? (/\s/.test(message) ? message : undefined)) : undefined;
    super(said ?? guidance[status] ?? 'The other server did not answer. Check its address and that it is on.');
  }
}

export async function pollRestoreRequests(signal?: AbortSignal): Promise<RestoreRequests> {
  const data = await requestJson('/api/system-backups/transfers/requests', {
    signal,
    timeout: 30_000,
    limit: 128 * 1024,
    unreadable: 'The answer could not be read. Try again.',
    refused: async (response) => new RestoreRequestApiError(response.status, await readBoundedJson(response, 8192).catch(() => undefined)),
  });
  if (!isRestoreRequests(data)) throw new Error('The answer could not be checked. Try again.');
  return data;
}
