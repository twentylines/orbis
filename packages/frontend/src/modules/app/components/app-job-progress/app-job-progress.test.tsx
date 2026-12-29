import { test, expect } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AppJob } from '@runtipi/common/schemas/app-job';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { AppJobCancel, AppJobProgress } from './app-job-progress';

const job: AppJob = {
  requestId: '00000000-0000-4000-8000-000000000001',
  appUrn: 'demo:store' as AppJob['appUrn'],
  command: 'backup',
  status: 'running',
  startedAt: 10000,
  updatedAt: 20000,
  message: '',
  phase: 'archiving',
  cancellable: true,
};
function render(value: AppJob | null, owner = '7', tasks: Partial<TaskRecord>[] = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['tasks'], { tasks });
  if (value) client.setQueryData(['app-job', owner, job.appUrn], value);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AppJobProgress owner={owner} appUrn={job.appUrn} />
    </QueryClientProvider>,
  );
}
test('shows actual backup phase and a distinct cancellation control', () => {
  const html = render(job);
  expect(html).toContain('Compressing backup');
  expect(html).toContain('Cancel operation');
  expect(html).not.toContain('Stop application');
  expect(html).not.toContain('%');
});
test('shows a noncancellable deployment without an enabled cancel control', () => {
  const html = render({ ...job, command: 'update', phase: 'publishing', cancellable: false });
  expect(html).toContain('Applying update');
  expect(html).toContain('Cancellation is unavailable');
  expect(html).not.toContain('Cancel operation');
});
test('cancelled operations do not invite retry or masquerade as failures', () => {
  const html = render({ ...job, status: 'cancelled', cancellable: false });
  expect(html).toContain('Cancelled');
  expect(html).not.toContain('Cancel operation');
  expect(html).not.toContain('Failed');
});
test('a pending cancellation is disabled and remains distinct from completion', () => {
  const client = new QueryClient();
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AppJobCancel owner="7" appUrn={job.appUrn} requestId={job.requestId} cancellable={false} status="cancelling" />
    </QueryClientProvider>,
  );
  expect(html).toContain('Cancelling');
  expect(html).toContain('disabled');
  expect(html).not.toContain('Completed');
});
test('loading a new session cannot display another session’s job', () => {
  expect(render(null, '8')).not.toContain('Cancel operation');
});
const task: Partial<TaskRecord> = {
  id: '00000000-0000-4000-8000-000000000002',
  appUrn: job.appUrn,
  action: 'uninstall',
  status: 'running',
  createdAt: '2026-12-26T10:00:00.000Z',
  updatedAt: '2026-12-26T10:00:00.000Z',
  startedAt: null,
};
test('there is a number as soon as the server knows how much is done', () => {
  expect(render(job)).toContain('aria-busy="true"');
  const html = render(job, '7', [{ ...task, id: job.requestId, action: 'backup', percent: 40 }]);
  expect(html).toContain('aria-valuenow="40"');
  expect(html).toContain('progress-number');
  expect(html).not.toContain('aria-busy');
});
test('an uninstall shows even though an older backup is the last job', () => {
  const html = render({ ...job, status: 'succeeded', cancellable: false }, '7', [task]);
  expect(html).toContain('Removing application');
  expect(html).toContain('role="progressbar"');
  expect(html).not.toContain('Completed');
});
