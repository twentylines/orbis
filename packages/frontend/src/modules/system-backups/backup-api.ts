import { checked } from '@/lib/checked';
import { readBoundedText, requestJson } from '@/lib/dashboard-json';
import { hasDashboardSessionAuthorization } from '@/lib/dashboard-session-transport';
import { UUID_V4 } from '@/lib/identifiers';
import { sendUpload, UploadError } from '@/lib/dashboard-upload';
import {
  exportListSchema,
  importJobSchema,
  importListSchema,
  parseBackupResponse,
  restoreStatusSchema,
  type BackupSnapshot,
  type ImportJob,
} from './contracts';
import { type } from 'arktype';

const ticketSchema = type({ ticket: /^[A-Za-z0-9_-]{43}$/ });
export type BackupCredentials = { password: string; totpCode?: string };
const conflictBodyLimit = 16 * 1024;
const accountMessages: Record<string, string> = {
  AUTH_ERROR_INVALID_PASSWORD: 'The current account password is incorrect. Use the password for this server, not the backup key.',
  AUTH_ERROR_TOTP_INVALID_CODE: 'The authentication code is incorrect or expired. Enter a new code for this account.',
};

export function safeBackupError(status: number, text: string): { message?: string; reason?: 'password' | 'totp' } {
  if ((status !== 400 && status !== 403 && status !== 409) || text.length > conflictBodyLimit) return {};
  try {
    const { message, reason } = JSON.parse(text) as { message?: unknown; reason?: unknown };
    if (typeof message !== 'string') return {};
    return {
      message: Object.hasOwn(accountMessages, message) ? accountMessages[message] : /^[A-Z][^<>{}]{8,398}[.!]$/.test(message) ? message : undefined,
      reason: status === 403 && (reason === 'password' || reason === 'totp') ? reason : undefined,
    };
  } catch {
    return {};
  }
}

const guidance: Record<number, string> = {
  400: 'Check your password, authentication code, backup passphrase and selected file, then try again.',
  401: 'Sign in again to continue. Backup status will be checked after sign-in.',
  403: 'This action needs an operator session and a valid authentication code, if enabled.',
  404: 'Full backup support or this saved backup is unavailable on this server.',
  409: 'The server could not safely continue. Refresh status and resolve active tasks, compatibility or recovery before retrying.',
  429: 'Too many attempts. Wait a minute before trying again.',
};
export class BackupApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly recognizedSafeMessage?: string,
    public readonly reason?: 'password' | 'totp',
  ) {
    super(
      ((status === 400 || status === 403 || status === 409) && recognizedSafeMessage) ||
        (guidance[status] ?? 'The backup request did not finish. Check the connection and refresh status before retrying.'),
    );
  }
}

export async function backupRefusal(response: Response) {
  const { status } = response;
  const text = status === 400 || status === 403 || status === 409 ? await readBoundedText(response, conflictBodyLimit).catch(() => '') : '';
  const { message, reason } = safeBackupError(status, text);
  return new BackupApiError(status, message, reason);
}

const root = '/api/system-backups';
function endpoint(path: string) {
  if (
    !/^\/(?:imports|restores|[a-f0-9-]{36})(?:\/[a-f0-9-]{36})?(?:\/(?:file|review|cancel|download|import))?$/.test(path) &&
    !/^\/restores\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/reuse$/.test(path) &&
    path !== ''
  )
    throw new Error('Invalid backup action.');
  return `${root}${path}`;
}
export async function backupRequest(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<unknown> {
  return requestJson(endpoint(path), {
    method,
    body,
    signal,
    refused: backupRefusal,
    unreadable: 'The server response could not be read. Refresh backup status before retrying.',
  });
}
export async function readBackups(signal?: AbortSignal): Promise<BackupSnapshot> {
  const [exports, imports, restore] = await Promise.all([
    backupRequest('', 'GET', undefined, signal),
    backupRequest('/imports', 'GET', undefined, signal),
    backupRequest('/restores', 'GET', undefined, signal),
  ]);
  return {
    exports: parseBackupResponse(exportListSchema, exports),
    imports: parseBackupResponse(importListSchema, imports),
    restore: parseBackupResponse(restoreStatusSchema, restore),
  };
}
export async function createImport(signal?: AbortSignal) {
  return parseBackupResponse(importJobSchema, await backupRequest('/imports', 'POST', {}, signal));
}

export async function uploadBackup(
  id: string,
  file: File,
  signal: AbortSignal,
  onProgress: (completed: number, total: number) => void,
): Promise<ImportJob> {
  let response: Awaited<ReturnType<typeof sendUpload>>;
  try {
    response = await sendUpload({
      method: 'PUT',
      url: endpoint(`/imports/${id}/file`),
      body: file,
      signal,
      onProgress: (event) => onProgress(event.loaded, event.lengthComputable ? event.total : file.size),
    });
  } catch (error) {
    if (error instanceof UploadError && error.reason === 'aborted')
      throw new DOMException('Upload cancelled. Check server status before retrying.', 'AbortError');
    throw new BackupApiError(0);
  }
  if (response.status < 200 || response.status >= 300)
    throw new BackupApiError(response.status, safeBackupError(response.status, response.text).message);
  try {
    const result = parseBackupResponse(importJobSchema, JSON.parse(response.text));
    if (result.id !== id || result.status !== 'uploaded' || result.uploadedBytes !== file.size) throw new Error();
    onProgress(file.size, file.size);
    return result;
  } catch {
    throw new Error('The complete upload could not be verified. Refresh status before retrying.');
  }
}

// Let the browser stream the attachment to disk instead of building an unbounded Blob in memory.
let downloadSequence = 0;
function submitBackupDownload(path: string, fields: Record<string, string | boolean>, onError: (message: string) => void): () => void {
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.title = 'Encrypted backup download';
  frame.name = `orbis-backup-download-${Date.now()}-${++downloadSequence}`;
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = path;
  form.target = frame.name;
  for (const [name, value] of Object.entries(fields)) {
    if (!value) continue;
    const field = document.createElement('input');
    field.type = 'hidden';
    field.name = name;
    field.value = String(value);
    form.append(field);
  }
  let submitted = false;
  frame.onload = () => {
    if (!submitted) return;
    try {
      const content = frame.contentDocument?.body?.textContent?.trim();
      if (content) onError('The download could not start. Check backup status and try again.');
    } catch {
      onError('The download could not be confirmed. Check the browser download status.');
    }
  };
  document.body.append(frame, form);
  submitted = true;
  try {
    form.submit();
  } catch (error) {
    frame.remove();
    throw error;
  } finally {
    for (const field of Array.from(form.elements)) if (field instanceof HTMLInputElement) field.value = '';
    form.remove();
  }
  return () => frame.remove();
}

export function downloadBackup(
  id: string,
  credentials: Partial<BackupCredentials>,
  onError: (message: string) => void,
  kind: 'backup' | 'settings' | 'history' = 'backup',
): () => void {
  if (kind === 'settings' && !UUID_V4.test(id)) throw new Error('Choose a valid settings backup.');
  if (kind === 'history' && !UUID_V4.test(id)) throw new Error('Choose a file from the history.');
  const places = { backup: '', settings: '/settings-bundles', history: '/history/taken' };
  const path = kind === 'backup' ? endpoint(`/${id}/download`) : `${root}${places[kind]}/${id}/download`;
  if (!hasDashboardSessionAuthorization()) return submitBackupDownload(path, credentials, onError);
  return prepareBackupDownload(path, { kind, id }, credentials, onError);
}

export function downloadAppBackup(urn: string, id: string, onError: (message: string) => void) {
  if (!/^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$/.test(urn) || !/^[a-zA-Z0-9._:-]{0,248}\.tar\.gz$/.test(id)) throw new Error('Choose a valid app backup.');
  const path = `/api/backups/${urn}/${id}/download`;
  if (!hasDashboardSessionAuthorization()) {
    window.open(path);
    return;
  }
  return prepareBackupDownload(path, { kind: 'app', urn, id }, {}, onError);
}

function prepareBackupDownload(
  path: string,
  archive: { kind: 'backup' | 'settings' | 'history'; id: string } | { kind: 'app'; urn: string; id: string },
  credentials: Record<string, string | boolean>,
  onError: (message: string) => void,
) {
  const controller = new AbortController();
  let removeFrame: (() => void) | undefined;

  void (async () => {
    try {
      const result = await requestJson('/api/auth/native-download-ticket', {
        body: archive,
        signal: controller.signal,
        timeout: 8000,
        refused: ({ status }) => new BackupApiError(status),
      });
      if (controller.signal.aborted) throw new Error('Download preparation interrupted.');
      const { ticket } = checked(ticketSchema, result, 'Invalid download authorization.');
      removeFrame = submitBackupDownload(path, { ...credentials, orbisDownloadTicket: ticket }, onError);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof BackupApiError && (error.status === 401 || error.status === 403)) {
        onError('Sign in again to start this download.');
      } else {
        onError('The download could not be prepared. Check backup status and try again.');
      }
    }
  })();

  return () => {
    controller.abort();
    removeFrame?.();
  };
}

export async function importSavedBackup(id: string, credentials: BackupCredentials, signal?: AbortSignal) {
  return parseBackupResponse(importJobSchema, await backupRequest(`/${id}/import`, 'POST', credentials.password ? credentials : {}, signal));
}
