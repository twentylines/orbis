import { checked, sha256 } from '@/lib/checked';
import { readBoundedJson, requestJson } from '@/lib/dashboard-json';
import { UUID_V4 } from '@/lib/identifiers';
import { sendUpload, UploadError } from '@/lib/dashboard-upload';
import { type } from 'arktype';
import { settingsBackupJobSchema, settingsBackupRestoreSelectionSchema, type SettingsBackupSelection } from '@runtipi/common/schemas/settings-backup';
import {
  settingsBackupImportJobSchema,
  settingsBackupImportListSchema,
  settingsBackupRestoreJobSchema,
} from '@runtipi/common/schemas/settings-backup-import';
import { parseBackupResponse } from './contracts';
import { safeBackupError, type BackupCredentials } from './backup-api';

const root = '/api/system-backups/settings-bundles';
const listSchema = type({ version: '1', jobs: settingsBackupJobSchema.array().atMostLength(32) }).onDeepUndeclaredKey('reject');
const restoreSchema = type({ job: settingsBackupRestoreJobSchema.or('null') }).onDeepUndeclaredKey('reject');
const downloadSchema = type({
  '+': 'reject',
  version: '1',
  href: 'string',
  filename: 'string',
  bytes: 'number.integer > 0 & number <= 9007199254740991',
  sha256,
});
const limit = 256 * 1024;
export class SettingsBundleApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reason?: 'password' | 'totp',
  ) {
    super(message);
  }
}
function path(value: string) {
  if (value === '' || value === '/imports' || value === '/restores') return root + value;
  const match = value.match(/^\/(?:([^/]+)\/(?:remove|download-info)|imports\/([^/]+)\/(?:file|review|restore|remove)|restores\/([^/]+)\/rollback)$/);
  const id = match?.[1] ?? match?.[2] ?? match?.[3];
  if (!id || !UUID_V4.test(id)) throw new Error('Invalid backup action.');
  return root + value;
}
async function refused(response: Response) {
  const { status } = response;
  // Only known account and backup errors are safe to display.
  const reason = status === 400 || status === 403 || status === 409 ? await readBoundedJson(response, limit).catch(() => null) : null;
  const safe = safeBackupError(status, JSON.stringify(reason));
  return new SettingsBundleApiError(
    status,
    safe.message ??
      (status === 401
        ? 'Sign in again to continue.'
        : status === 429
          ? 'Too many attempts. Wait a minute and try again.'
          : 'The backup could not continue. Refresh its status before trying again.'),
    safe.reason,
  );
}
export const settingsBundleRequest = async (url: string, method = 'GET', body?: unknown, signal?: AbortSignal) =>
  requestJson(path(url), {
    method,
    body,
    signal,
    timeout: 30_000,
    limit,
    refused,
    unreadable: 'The server response could not be verified. Refresh status before retrying.',
  });
export async function readSettingsExports(signal: AbortSignal) {
  return parseBackupResponse(listSchema, await settingsBundleRequest('', 'GET', undefined, signal));
}
export async function readSettingsImports(signal: AbortSignal) {
  return parseBackupResponse(settingsBackupImportListSchema, await settingsBundleRequest('/imports', 'GET', undefined, signal));
}
export async function readSettingsRestore(signal: AbortSignal) {
  return parseBackupResponse(restoreSchema, await settingsBundleRequest('/restores', 'GET', undefined, signal));
}
export async function createSettingsBundle(
  credentials: BackupCredentials,
  passphrase: string | undefined,
  selection: SettingsBackupSelection,
  signal?: AbortSignal,
) {
  return parseBackupResponse(
    settingsBackupJobSchema,
    await settingsBundleRequest('', 'POST', { ...credentials, ...(passphrase === undefined ? {} : { passphrase }), selection }, signal),
  );
}
export async function settingsBundleDownloadInfo(id: string, signal?: AbortSignal) {
  const unverified = 'Download information could not be verified.';
  const { version: _, ...info } = checked(downloadSchema, await settingsBundleRequest(`/${id}/download-info`, 'GET', undefined, signal), unverified);
  if (info.href !== `${root}/${id}/download` || info.filename !== `orbis-settings-${id}.orbis-settings`) throw new Error(unverified);
  return info;
}
export async function createSettingsImport(credentials?: BackupCredentials, signal?: AbortSignal) {
  return parseBackupResponse(settingsBackupImportJobSchema, await settingsBundleRequest('/imports', 'POST', credentials ?? {}, signal));
}
export async function uploadSettingsImport(id: string, file: File, onProgress: (done: number, total: number) => void, signal: AbortSignal) {
  let result: Awaited<ReturnType<typeof sendUpload>>;
  try {
    result = await sendUpload({
      method: 'PUT',
      url: path(`/imports/${id}/file`),
      body: file,
      signal,
      timeout: 30 * 60_000,
      responseLimit: limit,
      onProgress: (event) => onProgress(event.loaded, event.lengthComputable ? event.total : file.size),
    });
  } catch (error) {
    if (error instanceof UploadError && error.reason === 'aborted') throw new DOMException('Upload cancelled. Refresh status.', 'AbortError');
    throw new Error('Upload disconnected. Refresh status before retrying.');
  }
  try {
    if (result.status < 200 || result.status >= 300 || result.text.length > limit) throw new Error();
    const job = parseBackupResponse(settingsBackupImportJobSchema, JSON.parse(result.text));
    if (job.id !== id || job.status !== 'uploaded' || job.uploadedBytes !== file.size) throw new Error();
    return job;
  } catch {
    throw new Error('Upload could not be verified. Refresh status before retrying.');
  }
}
export async function reviewSettingsImport(id: string, credentials: BackupCredentials, passphrase: string, signal?: AbortSignal) {
  return parseBackupResponse(
    settingsBackupImportJobSchema,
    await settingsBundleRequest(`/imports/${id}/review`, 'POST', { ...credentials, passphrase }, signal),
  );
}
export async function restoreSettingsImport(
  id: string,
  credentials: BackupCredentials,
  passphrase: string,
  selection: { version: 1; reviewId: string; archiveSha256: string; contents: SettingsBackupSelection },
  signal?: AbortSignal,
) {
  settingsBackupRestoreSelectionSchema.assert(selection);
  return parseBackupResponse(
    settingsBackupRestoreJobSchema,
    await settingsBundleRequest(`/imports/${id}/restore`, 'POST', { ...credentials, passphrase, selection }, signal),
  );
}
export async function rollbackSettingsRestore(id: string, credentials: BackupCredentials, signal?: AbortSignal) {
  return parseBackupResponse(settingsBackupRestoreJobSchema, await settingsBundleRequest(`/restores/${id}/rollback`, 'POST', credentials, signal));
}
