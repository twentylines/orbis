import { readBoundedText, requestJson, sendJson } from '@/lib/dashboard-json';
import { UUID_V4 } from '@/lib/identifiers';
import type { RestoreJob } from '@/modules/system-backups/contracts';

const conflictBodyLimit = 16 * 1024;
const accountMessages: Record<string, string> = {
  AUTH_ERROR_INVALID_PASSWORD: 'The current account password is incorrect. Use the password for this server, not the backup key.',
  AUTH_ERROR_TOTP_INVALID_CODE: 'The authentication code is incorrect or expired. Enter a new code for this account.',
};
const guidance: Record<number, string> = {
  400: 'Check your password, authentication code, backup passphrase and selected file, then try again.',
  401: 'Sign in again to continue. Backup status will be checked after sign-in.',
  403: 'This action needs an operator session and a valid authentication code, if enabled.',
  404: 'Full backup support or this saved backup is unavailable on this server.',
  409: 'The server could not safely continue. Refresh status and resolve active tasks, compatibility or recovery before retrying.',
  429: 'Too many attempts. Wait a minute before trying again.',
};

function safeBackupErrorMessage(status: number, text: string): string | undefined {
  if ((status !== 400 && status !== 409) || text.length > conflictBodyLimit) return undefined;
  try {
    const message = (JSON.parse(text) as { message?: unknown } | null)?.message;
    if (typeof message !== 'string') return undefined;
    return accountMessages[message] ?? (/^[A-Z][^<>{}]{8,398}[.!]$/.test(message) ? message : undefined);
  } catch {
    return undefined;
  }
}

export async function restoreStatusRequest(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<unknown> {
  if (!/^\/restores(?:\/[a-f0-9-]{36}\/cancel)?$/.test(path)) throw new Error('Invalid backup action.');
  return requestJson(`/api/system-backups${path}`, {
    method,
    body,
    signal,
    refused: async (response) => {
      const text = response.status === 400 || response.status === 409 ? await readBoundedText(response, conflictBodyLimit).catch(() => '') : '';
      const safe = safeBackupErrorMessage(response.status, text);
      return new Error(
        ((response.status === 400 || response.status === 409) && safe) ||
          (guidance[response.status] ?? 'The backup request did not finish. Check the connection and refresh status before retrying.'),
      );
    },
    unreadable: 'The server response could not be read. Refresh backup status before retrying.',
  });
}

function isRestoreJob(v: unknown): v is RestoreJob {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    UUID_V4.test(o.id) &&
    (o.status === 'running' || o.status === 'succeeded' || o.status === 'rolled-back') &&
    typeof o.stage === 'string' &&
    o.stage.length <= 64 &&
    typeof o.message === 'string' &&
    o.message.length <= 1024 &&
    typeof o.canCancel === 'boolean' &&
    typeof o.updatedAt === 'number' &&
    o.updatedAt > 0 &&
    (!Object.hasOwn(o, 'local') || o.local === true) &&
    (o.percent === null || (typeof o.percent === 'number' && o.percent >= 0 && o.percent <= 100))
  );
}

export function isRestoreStatus(v: unknown): v is { job: RestoreJob | null } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const job = (v as Record<string, unknown>).job;
  return job === null || isRestoreJob(job);
}

/** The newest whole-server restore, or undefined when this session cannot read it. */
export async function readRestoreJob(): Promise<RestoreJob | null | undefined> {
  const raw = await restoreStatusRequest('/restores', 'GET', undefined, AbortSignal.timeout(8000)).catch(() => undefined);
  return isRestoreStatus(raw) ? raw.job : undefined;
}

/** The same without a session. A proxy also answers 404 while Orbis is away, so only its own words mean that this restore is over. */
export async function readRestoreProgress(id: string): Promise<RestoreJob | null | undefined> {
  try {
    const response = await sendJson('/api/system-backups/setup/progress', { body: { id }, timeout: 8000 });
    const raw: unknown = JSON.parse(await readBoundedText(response, conflictBodyLimit));
    if (response.ok) return isRestoreStatus(raw) && raw.job?.id === id ? raw.job : undefined;
    return response.status === 404 && (raw as { message?: unknown } | null)?.message === 'This restore is over.' ? null : undefined;
  } catch {
    return undefined;
  }
}
