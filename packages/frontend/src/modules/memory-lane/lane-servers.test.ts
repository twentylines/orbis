import { expect, it } from 'vitest';
import type { HistorySnapshot } from '@/modules/history/history-api';
import { briefOf } from './lane-servers';

const history = (more: object = {}) =>
  ({
    available: true,
    run: null,
    restore: null,
    locked: false,
    problem: null,
    place: { state: null },
    moments: [],
    ...more,
  }) as unknown as HistorySnapshot;

it('says in a few words how the backups of a server are', () => {
  expect(briefOf(undefined, true)).toEqual({ words: 'Offline', away: true });
  expect(briefOf(undefined, true, { kind: 'offline', label: 'Suspended' })).toEqual({ words: 'Suspended', away: true });
  expect(briefOf(undefined, false).words).toBe('Checking');
  expect(briefOf(history({ available: false }), false).words).toBe('Older Orbis');
  expect(briefOf(history(), false).words).toBe('No backup yet');
  expect(briefOf(history({ run: { status: 'running', percent: 41.8 } }), false).words).toBe('Backing up 41%');
  expect(briefOf(history({ restore: { status: 'running', percent: null } }), false).words).toBe('Restoring');
  expect(briefOf(history({ locked: true, moments: [{ at: Date.now() }] }), false)).toEqual({ words: 'Locked', bad: true });
  expect(briefOf(history({ place: { state: 'full' } }), false)).toEqual({ words: 'Disk full', bad: true });
  expect(briefOf(history({ moments: [{ at: Date.now() - 3_600_000 }] }), false).more).toBe('Last backup');
});
