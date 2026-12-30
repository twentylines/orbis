import { expect, test } from 'bun:test';
import { coasted } from '@/components/recovery-progress/restore-flight';
import { isConnecting, serverState } from '@/desktop/server-state';
import { updateWay } from './update-way';

const job = (phase: string, more: object = {}) => ({ state: 'running', targetTag: 'v0.9.15', phase, ...more });
const loaded = (more: object) => ({
  download: {
    schema: 'orbis.download-progress.v1' as const,
    phase: 'downloading' as const,
    currentBytes: 0,
    totalBytes: 100,
    totalKnown: true,
    alreadyCached: false,
    layersComplete: 0,
    layersTotal: 4,
    updatedAt: 1,
    ...more,
  },
});

test('an update only goes forward from its first step to its last', () => {
  const ways = [
    job('preparing'),
    job('backing-up', { backupPercent: 40 }),
    job('downloading'),
    job('downloading', loaded({ currentBytes: 50 })),
    job('downloading', loaded({ phase: 'extracting', currentBytes: 100, layersComplete: 2 })),
    job('downloading', loaded({ phase: 'complete', currentBytes: 100 })),
    job('stopping'),
    job('snapshotting'),
    job('installing'),
    job('starting'),
    job('verifying'),
  ].map((each) => updateWay(each, false)?.at ?? -1);
  expect(ways).toEqual([...ways].sort((a, b) => a - b));
  expect(ways[0]).toBe(0);
  expect(Math.max(...ways)).toBeLessThan(1);
});

test('known bytes are not guessed ahead of, and a server that is away may go to the end', () => {
  const known = updateWay(job('downloading', loaded({ currentBytes: 50 })), false);
  expect(known?.to).toBe(known?.at as number);
  expect(updateWay(job('downloading'), false)?.to).toBe(0.6);
  expect(updateWay(job('snapshotting'), true)).toEqual({ at: 0.64, to: 0.98 });
  expect(
    [undefined, { ...job('verifying'), state: 'complete' }, { ...job('recovering'), state: 'recovering' }].map((each) => updateWay(each, false)),
  ).toEqual([undefined, undefined, undefined]);
  expect(coasted(0.64, 600, 0.98)).toBeLessThanOrEqual(0.98);
  expect(coasted(0.9, 50, 0.6)).toBe(0.9);
});

test('a server is connecting before it is offline', () => {
  const minute = 60_000;
  const now = Date.now();
  const running = { job: { state: 'queued' } };
  expect(serverState({ offline: { since: now, quietFor: 0 }, now })).toEqual({ kind: 'checking', label: 'Connecting' });
  expect(serverState({ offline: { since: now, quietFor: 3 * minute }, now }).label).toStartWith('Offline since');
  // A server with an older Orbis does not say how long it has been waiting.
  expect(serverState({ offline: {}, now }).kind).toBe('offline');
  expect(serverState({ failed: true, updateReadAt: now - minute, now }).label).toBe('Connecting');
  expect(serverState({ failed: true, now }).label).toBe('Offline');
  expect(serverState({ update: running, now })).toEqual({ kind: 'updating', label: 'Updating' });
  const away = { update: running, offline: { quietFor: 5 * minute }, now };
  expect(serverState({ ...away, updateReadAt: now - 5 * minute })).toEqual({ kind: 'updating', label: 'Connecting' });
  expect(serverState({ ...away, updateReadAt: now - 20 * minute }).kind).toBe('offline');
  expect([isConnecting(undefined), isConnecting({ quietFor: 1 })]).toEqual([false, true]);
});
