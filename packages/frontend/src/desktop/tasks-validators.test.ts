import { expect, test } from 'bun:test';
import { taskAttentionLedgerSchema, taskHistorySchema } from '@runtipi/common/schemas/task-history';
import { isTaskAttentionLedger, isTaskHistory } from './tasks-validators';

const uuid = '3a8c6a76-2040-4962-be53-5e54730576e0';
const nilUuid = '00000000-0000-0000-0000-000000000000';

test('isTaskHistory matches taskHistorySchema on good and bad samples', () => {
  const validTask = {
    id: uuid,
    appUrn: 'jellyfin:main',
    displayName: 'Jellyfin',
    action: 'update',
    status: 'running',
    phase: 'pulling_images',
    createdAt: '2026-10-28T00:00:00Z',
    updatedAt: '2026-10-28T00:01:00Z',
    startedAt: '2026-10-28T00:00:05Z',
    finishedAt: null,
    attentionRevision: 2,
    cancellable: true,
  };
  const validHistory = {
    tasks: [validTask],
    storage: 'persistent',
    sampledAt: '2026-10-28T00:02:00Z',
    retentionDays: 30,
    limit: 300,
  };
  const samples: unknown[] = [
    validHistory,
    { ...validHistory, tasks: [{ ...validTask, portChanges: [{ dns: true }, { from: 8080, to: 8081 }] }] },
    { ...validHistory, tasks: [{ ...validTask, portChanges: [null] }] },
    { ...validHistory, tasks: [{ ...validTask, portChanges: [{ from: 53 }] }] },
    {
      ...validHistory,
      storage: 'unavailable',
      tasks: [
        {
          id: nilUuid,
          appUrn: 'plain',
          action: 'start',
          status: 'queued',
          createdAt: '2026-10-28T00:00:00Z',
          updatedAt: '2026-10-28T00:00:00Z',
          startedAt: null,
          finishedAt: null,
        },
      ],
    },
    null,
    {},
    { ...validHistory, retentionDays: 7 },
    { ...validHistory, limit: 100 },
    { ...validHistory, storage: 'memory' },
    { ...validHistory, sampledAt: 'not-a-date' },
    { ...validHistory, tasks: [{ ...validTask, id: '12345678-1234-9234-1234-1234567890ab' }] },
    { ...validHistory, tasks: [{ ...validTask, displayName: '' }] },
    { ...validHistory, tasks: [{ ...validTask, displayName: undefined }] },
    { ...validHistory, tasks: [{ ...validTask, phase: undefined }] },
    { ...validHistory, tasks: [{ ...validTask, attentionRevision: -1 }] },
    { ...validHistory, tasks: [{ ...validTask, attentionRevision: undefined }] },
    { ...validHistory, tasks: [{ ...validTask, cancellable: undefined }] },
    ...[0, 40.5, 100, 101, -1, '40', undefined].map((percent) => ({ ...validHistory, tasks: [{ ...validTask, percent }] })),
    { ...validHistory, tasks: [{ ...validTask, status: 'failed', error: 'Port 80 is already in use.', log: 'web | stopped' }] },
    { ...validHistory, tasks: [{ ...validTask, error: undefined }] },
    { ...validHistory, tasks: [{ ...validTask, error: 'e'.repeat(601) }] },
    { ...validHistory, tasks: [{ ...validTask, log: 'l'.repeat(3001) }] },
    { ...validHistory, tasks: [{ ...validTask, log: 5 }] },
    { ...validHistory, tasks: [{ ...validTask, error: 'Port 8080 is already in use.', server: { id: uuid, name: 'Attic', pairing: 'p' } }] },
    { ...validHistory, tasks: [{ ...validTask, server: null }] },
    { ...validHistory, tasks: [{ ...validTask, server: { id: uuid, name: 'x'.repeat(65), pairing: 'p' } }] },
    { ...validHistory, tasks: [{ ...validTask, server: { id: uuid, name: 'Attic' } }] },
    { ...validHistory, tasks: [{ ...validTask, action: 'unknown' }] },
    { ...validHistory, tasks: [{ ...validTask, status: 'done' }] },
    { ...validHistory, tasks: Array.from({ length: 2001 }, () => validTask) },
  ];
  for (const sample of samples) {
    expect(isTaskHistory(sample)).toBe(taskHistorySchema.allows(sample));
  }
});

test('isTaskAttentionLedger matches taskAttentionLedgerSchema on good and bad samples', () => {
  const key = `${uuid}:failed:0`;
  const samples: unknown[] = [
    { version: 1, keys: [] },
    { version: 1, keys: [key, `${uuid}:interrupted:12`, `${uuid}:unconfirmed:999`] },
    null,
    [],
    { version: 2, keys: [] },
    { version: 1, keys: [], extra: true },
    { version: 1, keys: [key, key] },
    { version: 1, keys: [`${uuid}:failed:01`] },
    { version: 1, keys: [`${uuid}:succeeded:0`] },
    { version: 1, keys: ['not-a-key'] },
    { version: 1, keys: Array.from({ length: 4097 }, (_, i) => `${uuid}:failed:${i}`) },
  ];
  for (const sample of samples) {
    expect(isTaskAttentionLedger(sample)).toBe(taskAttentionLedgerSchema.allows(sample));
  }
});
