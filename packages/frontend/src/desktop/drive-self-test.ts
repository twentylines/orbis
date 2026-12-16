import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { DriveHealth } from '@runtipi/common/schemas/drive-health';

export type DriveSelfTest = { id: string; kind: 'short' | 'extended' | 'abort'; serverId?: string | null };

export function driveSelfTestIssue(kind: DriveSelfTest['kind'] | undefined, drive: Pick<DriveHealth, 'selfTest'> | undefined, delayed: boolean) {
  if (!kind || kind === 'abort') return null;
  if (delayed) return 'Drive readings are delayed. Cancel and refresh before starting a test.';
  if (!drive) return 'This drive is no longer reported. Cancel and refresh the drive list.';
  if (drive.selfTest.running) return 'A self-test is already running on this drive.';
  if (!drive.selfTest.supported) return 'This drive is no longer reporting self-test support.';
  return null;
}

const deviceReasons = new Set([
  'This drive already has a test running.',
  'A self-test is already running on this drive.',
  'This drive has no running self-test to stop.',
  'The selected drive is no longer connected.',
  'The drive did not accept the self-test request.',
  'A drive operation is in progress. Wait and try again.',
]);

export async function requestDriveSelfTest(
  { id, kind, serverId }: DriveSelfTest,
  request: (url: string, init: RequestInit) => Promise<Response> = dashboardFetch,
): Promise<string> {
  const payload = { id, kind };
  const response = await request(serverId ? `/api/cluster/servers/${encodeURIComponent(serverId)}/command` : '/api/host-updates/drives/test', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(serverId ? { action: 'drive-self-test', payload } : payload),
    signal: AbortSignal.timeout(40_000),
  }).catch(() => {
    throw new Error('Refresh drive health to check whether the test started.');
  });
  const result = (await response.json().catch(() => null)) as { accepted?: unknown; message?: unknown } | null;
  if (response.status === 401) throw new Error('Sign in again before running a drive test.');
  if (response.status === 403) throw new Error('Sign in as an operator to run a drive test.');
  const message = typeof result?.message === 'string' ? result.message : null;
  if (!response.ok || result?.accepted !== true) {
    // Only surface the device's actionable responses. Proxy and transport
    // diagnostics must not appear as a command result.
    throw new Error(
      message && deviceReasons.has(message) ? message : 'The self-test request could not be completed. Refresh drive health before trying again.',
    );
  }
  return message || 'Self-test request accepted.';
}

export function driveTestProgress(test: Pick<DriveHealth['selfTest'], 'running' | 'remainingPercent'>, delayed: boolean) {
  const left = test.remainingPercent;
  if (!test.running || delayed || left === null || !Number.isFinite(left) || left < 0 || left > 100) return undefined;
  return 100 - left;
}
