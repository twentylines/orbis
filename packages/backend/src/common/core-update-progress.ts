import { type } from 'arktype';
import { isUpdateIssue } from '@runtipi/common/schemas/update-issues';

const count = type('0 <= number.integer <= 9007199254740991');
const download = type({
  schema: "'orbis.download-progress.v1'",
  phase: "'downloading' | 'extracting' | 'complete'",
  currentBytes: count,
  totalBytes: count.or('null'),
  totalKnown: 'boolean',
  alreadyCached: 'boolean',
  layersComplete: count,
  layersTotal: count,
  updatedAt: 'number > 0',
})
  .onUndeclaredKey('reject')
  .narrow(
    (item) =>
      Number.isFinite(item.updatedAt) &&
      item.totalKnown === (item.totalBytes !== null) &&
      (item.totalBytes === null || item.currentBytes <= item.totalBytes) &&
      item.layersComplete <= item.layersTotal &&
      (!item.alreadyCached || (item.phase === 'complete' && item.currentBytes === 0 && item.totalBytes === 0)),
  );

const job = type({
  id: type('string').narrow((value) => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)),
  state: "'queued' | 'running' | 'recovering' | 'complete' | 'failed' | 'interrupted'",
  targetTag: type('string <= 100').narrow((value) => /^v\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/.test(value)),
  phase:
    "null | 'preparing' | 'downloading' | 'updating-sentinel' | 'updating-host' | 'installing' | 'restarting' | 'starting' | 'verifying' | 'recovering'",
  'issue?': 'string',
  'download?': download,
  'component?': type({ completed: count, total: '1 <= number.integer <= 64' }).onUndeclaredKey('reject'),
})
  .onUndeclaredKey('reject')
  .narrow((job) => job.issue === undefined || job.state === 'interrupted' || job.state === 'failed')
  .narrow(
    (job) =>
      !job.component ||
      (job.state === 'running' &&
        (job.phase === 'updating-host' || job.phase === 'updating-sentinel') &&
        job.component.completed <= job.component.total),
  );
const schema = type({ version: '1', job: job.or('null') }).onUndeclaredKey('reject');
export type CoreUpdateProgress = typeof schema.infer;
export function parseCoreUpdateProgress(value: unknown): CoreUpdateProgress {
  if (!schema.allows(value)) throw new Error('Core update progress is unavailable.');
  // A newer Host can report codes this dashboard cannot explain yet.
  if (value.job?.issue !== undefined && !isUpdateIssue(value.job.issue)) {
    const { issue: _issue, ...job } = value.job;
    return { ...value, job };
  }
  return value;
}
