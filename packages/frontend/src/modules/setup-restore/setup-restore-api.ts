import type { SetupHistoryOpen, SetupRestore, SetupSource } from '@runtipi/common/types';
import { type } from 'arktype';
import { checked, safeCount, uuidV4 } from '@/lib/checked';
import { requestJson } from '@/lib/dashboard-json';
import { backupRefusal } from '../system-backups/backup-api';
import { restoreJobSchema } from '../system-backups/contracts';

const time = 'number.integer > 0';
const text = 'string <= 4096';
const folders = type({ folders: type(text).array().atMostLength(64) });
const moment = type({
  id: uuidV4,
  at: time,
  serverName: type('string <= 256').or('null'),
  bytes: type(safeCount).or('null'),
  apps: type('string <= 511').array(),
  whole: 'boolean',
});
const history = type({ history: uuidV4, until: time, moments: moment.array() });
const review = type({
  until: time,
  version: 'string <= 128',
  bytes: safeCount,
  apps: 'string[]',
  gone: 'string[]',
  notes: 'string[]',
  media: 'boolean',
});
const job = type({ job: restoreJobSchema.or('null') });
export type OpenedHistory = typeof history.infer;
export type HistoryMoment = typeof moment.infer;
export type HistoryReview = typeof review.infer;

async function ask<T>(action: string, body: object, schema: (value: unknown) => T | type.errors, signal?: AbortSignal) {
  const answer = await requestJson(`/api/system-backups/setup/${action}`, { body, signal, refused: backupRefusal });
  return checked(schema, answer, 'The answer of this server could not be read. Try again.');
}

export const findHistories = (signal?: AbortSignal, folder?: string) => ask('find', folder ? { folder } : {}, folders, signal);
export const openHistory = (input: SetupHistoryOpen) => ask('open', input, history);
export const checkMoment = (source: SetupSource) => ask('check', source, review);
export const restoreMoment = (input: SetupRestore) => ask('restore', input, job);
export const readRestore = (id: string, signal?: AbortSignal) => ask('progress', { id }, job, signal);
