import { describe, expect, test } from 'vitest';
import { BackupApiError } from '../system-backups/backup-api';
import { accountProblem } from '../system-backups/backup-account-fields';
import { restoreNoticeText } from './restore-notice';

const at = new Date(2026, 11, 20, 3, 0).getTime();
const kept = new Date(2026, 11, 20, 14, 5).getTime();
const moments: Record<string, number> = { older: at, safety: kept };
const notice = {
  id: 'safety',
  state: 'complete' as 'complete' | 'undone',
  moment: 'older',
  app: 'nextcloud:store' as string | null,
  path: null as string | null,
  safetyMoment: 'safety' as string | null,
  at: kept,
  reason: null as string | null,
};
const text = (value: typeof notice) =>
  restoreNoticeText(
    value,
    () => 'Nextcloud',
    (id) => (id ? moments[id] : undefined),
  );

describe('the notice after a put back', () => {
  test('names one file, where the replaced version is kept, and the moment it came from', () => {
    const { title, body } = text({ ...notice, path: 'data/album/photo.jpg' });
    expect(title).toBe('Put back');
    expect(body).toMatch(/^photo\.jpg from Nextcloud is back as it was .+ at .+\. The version it replaced is kept in the moment of .+\.$/);
  });

  test('one app and the whole server', () => {
    expect(text(notice).body).toContain('Nextcloud as it was before is kept in the moment of');
    expect(text({ ...notice, app: null, safetyMoment: null }).body).toMatch(/^The server is back as it was .+\.$/);
  });

  test('an undone put back says why', () => {
    expect(text({ ...notice, state: 'undone', reason: 'The disk is full.' })).toEqual({
      title: 'Not put back',
      body: 'Nextcloud was not put back. The disk is full.',
    });
  });
});

test('a wrong password or code belongs to its field', () => {
  expect(accountProblem(new BackupApiError(403, 'The account password is incorrect.', 'password'))).toEqual({
    field: 'password',
    message: 'The account password is incorrect.',
  });
  expect(accountProblem(new BackupApiError(403, 'The authentication code is incorrect or expired.', 'totp'))?.field).toBe('totp');
  expect(accountProblem(new BackupApiError(409, 'Busy.'))).toBeNull();
  expect(accountProblem(new Error('x'))).toBeNull();
});
