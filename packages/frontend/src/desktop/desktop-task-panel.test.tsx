import { expect, mock, test } from 'bun:test';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { createAppQueryClient } from '@/lib/query-client';
import { DesktopTaskPanel, TaskDetails } from './desktop-task-panel';
import { panelPlace, panelPosition } from './use-panel-position';
import { groupTaskCentreAttempts, taskCentreRecords } from './task-centre-model';
import { RestoreRequestsContext } from '@/modules/host-transfer/receiver-request-context';
import type { IncomingRestoreRequest } from '@/modules/host-transfer/receiver-request-api';
function task(status: TaskRecord['status'], index = 1): TaskRecord {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    appUrn: 'jellyfin:main' as TaskRecord['appUrn'],
    displayName: 'Jellyfin',
    action: 'update',
    status,
    createdAt: '2026-11-13T00:00:00Z',
    updatedAt: `2026-11-13T00:${String(index).padStart(2, '0')}:00Z`,
    startedAt: null,
    finishedAt: null,
  };
}
function render(overrides: Partial<Parameters<typeof DesktopTaskPanel>[0]> = {}) {
  return renderToStaticMarkup(
    <QueryClientProvider client={createAppQueryClient()}>
      <MemoryRouter>
        <DesktopTaskPanel
          tasks={[]}
          loading={false}
          failed={false}
          storageUnavailable={false}
          pendingRequests={0}
          criticalUpdate={false}
          retry={mock()}
          close={mock()}
          {...overrides}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test('default sections are mutually exclusive, and the full available list is accessible without a three-record cap', () => {
  const markup = render({ tasks: [1, 2, 3, 4, 5].map((i) => task('succeeded', i)) });
  expect(markup.match(/data-task-key=/g)).toHaveLength(5);
  expect(markup).toContain('Search task activity');
  expect(markup).toContain('Close task centre');
  expect(markup).not.toContain('latest 3');
  expect(markup).not.toContain('Open Time Machine');
  expect(markup).toContain('data-focus-surface="parent"');
});

test('every row keeps a details action even when activity visibility is unavailable', () => {
  const markup = render({ tasks: [task('failed'), task('succeeded', 2)] });
  expect(markup.match(/class="task-centre-row-action"/g)).toHaveLength(2);
  expect(markup).not.toContain('Dismiss Update Jellyfin from activity');
});

test('compact rows open details, keep failures grouped, and do not expose link clutter or invented progress', () => {
  const markup = render({ tasks: [task('failed'), task('failed', 2), task('unconfirmed', 3)] });
  expect(markup.match(/data-task-key=/g)).toHaveLength(2);
  expect(markup).toContain('2 attempts');
  expect(markup).toContain('Awaiting confirmation');
  expect(markup).not.toContain('View app tasks');
  expect(markup).not.toContain('0 B');
  expect(markup).not.toContain('<progress');
});

test('loading, missing services and storage failures remain distinct from nothing running', () => {
  const loading = render({ loading: true });
  expect(loading).toContain('Reading operations');
  expect(loading).not.toContain('class="task-centre-warning"');
  const empty = render();
  expect(empty).toContain('No recent activity');
  expect(empty).not.toContain('<small>available</small>');
  const markup = render({ failed: true, storageUnavailable: true });
  expect(markup).toContain('Limited activity');
  expect(markup).toContain('Retry unavailable activity sources');
  expect(markup).toContain('may be lost on restart');
  expect(markup).not.toContain('Nothing running');
  const partial = render({
    systemActivity: { records: [], notices: [{ message: 'Backups could not be refreshed.' }], loading: false, incomplete: true },
  });
  expect(partial).toContain('Backups could not be refreshed');
  expect(partial).not.toContain('Nothing running');
});

test('partial counts stay plain and failures share one collapsed warning with a real Retry affordance', () => {
  const markup = render({
    tasks: [task('failed'), task('succeeded', 2)],
    failed: true,
    systemActivity: {
      records: [],
      notices: [{ message: 'Orbis update status is unavailable.', retry: mock() }, { message: 'Settings backups could not be refreshed.' }],
      loading: false,
      incomplete: true,
    },
  });
  expect(markup).toContain('<strong part="category.detail">1</strong><span part="category.label">Needs attention</span>');
  expect(markup).toContain('<strong part="category.detail">2</strong><span part="category.label">History</span>');
  expect(markup.match(/class="task-centre-warning"/g)).toHaveLength(1);
  expect(markup).toContain('Counts are partial.');
  expect(markup).toMatch(
    /aria-hidden="true" inert=""><div class="task-centre-disclosure-content"><ul part="notice.text" class="task-centre-warning-details">/,
  );
  expect(markup).toContain('aria-label="Retry unavailable activity sources"');
  expect(markup).toContain('Orbis update status is unavailable.');
  expect(markup).toContain('Task history could not be refreshed.');
  expect(markup).toContain('Settings backups could not be refreshed.');
  expect(markup).not.toContain('<small>available</small>');
  expect(markup).not.toContain('2+');
  expect(markup.match(/data-task-key=/g)).toHaveLength(2);
});

test('restricted sources explain missing activity without a pretend Retry action', () => {
  const markup = render({
    systemActivity: {
      records: [],
      notices: [{ message: 'System activity is restricted to an authorized operator session.' }],
      loading: false,
      incomplete: true,
    },
  });
  expect(markup).toContain('System activity is restricted');
  expect(markup).toContain('Counts are partial.');
  expect(markup).not.toContain('Retry unavailable activity sources');
});

test('detail view retains exact attempts and supported diagnostics without decorative retry or cancel controls', () => {
  const record = groupTaskCentreAttempts(taskCentreRecords({ tasks: [task('failed'), task('failed', 2)] }))[0];
  if (!record) throw Error('Missing fixture');
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={createAppQueryClient()}>
      <MemoryRouter>
        <TaskDetails record={record} close={mock()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(markup).toContain('2 attempts');
  expect(markup).toContain(task('failed').id);
  expect(markup).toContain(task('failed', 2).id);
  expect(markup).toContain('/apps/main/jellyfin');
  expect(markup).toContain('/settings?tab=logs');
  expect(markup).toContain('no reason is available here');
  expect(markup).not.toContain('App log');
  expect(markup).not.toContain('>Retry<');
  expect(markup).not.toContain('>Cancel<');
});

const failedDetails = (error: string) => {
  const failed = { ...task('failed'), action: 'reset' as const, error, log: 'web  | listening\nweb  | <exit>' };
  const [record] = groupTaskCentreAttempts(taskCentreRecords({ tasks: [failed] }));
  if (!record) throw Error('Missing fixture');
  return renderToStaticMarkup(
    <QueryClientProvider client={createAppQueryClient()}>
      <MemoryRouter>
        <TaskDetails record={record} close={mock()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

test('a failed task shows its reason and the matching part of the app log', () => {
  const markup = failedDetails('Port 8080 is already in use.');
  expect(markup).toContain('<p>Port 8080 is already in use.</p>');
  expect(markup).toContain('App log</h4><pre tabindex="0">web  | listening\nweb  | &lt;exit&gt;</pre>');
  expect(markup).not.toContain('no reason is available');
  expect(markup).not.toContain('raw-error');
});

test('a failed task keeps the raw text of its error under the facts', () => {
  const markup = failedDetails('The app could not be started.\nexit status 1');
  expect(markup).toContain('<p>The app could not be started.</p>');
  expect(markup.split('</dl>')[1]).toContain('The app could not be started.\nexit status 1</span>');
});

test('incoming restore controls remain mounted for actual cancellation and transfer progress', () => {
  const request: IncomingRestoreRequest = {
    version: 2,
    id: task('running').id,
    digits: '482913',
    message: '',
    status: 'exporting',
    expiresAt: Date.now() + 60000,
    completedBytes: 0,
    totalBytes: null,
    exportProgress: { stage: 'encrypting', completedBytes: 512, totalBytes: 1024 },
  };
  const requests = {
    authority: {},
    snapshot: { version: 2 as const, incoming: [request], outgoing: [] },
    pendingCount: 0,
    available: true,
    error: null,
    refresh: mock(),
    remember: mock(),
    review: mock(),
  };
  const markup = renderToStaticMarkup(
    <MemoryRouter>
      <RestoreRequestsContext.Provider value={requests}>
        <DesktopTaskPanel
          tasks={[]}
          loading={false}
          failed={false}
          storageUnavailable={false}
          pendingRequests={0}
          criticalUpdate={false}
          retry={mock()}
          close={mock()}
          restoreRequests={requests}
        />
      </RestoreRequestsContext.Provider>
    </MemoryRouter>,
  );
  expect(markup).toContain('Export backup to another server');
  expect(markup).toContain('512 B of 1 KiB');
  expect(markup).toContain('Cancel');
  expect(markup).toContain('task-centre-requests');
  expect(requests.remember).not.toHaveBeenCalled();
});

test('phone and desktop positioning maintains outer gutters for the new panel width', () => {
  for (const viewport of [320, 390, 1280])
    for (const left of [16, viewport / 2, viewport - 60]) {
      const width = Math.min(540, viewport - 32);
      const position = panelPosition({ left, right: left + 44, bottom: 64 }, width, viewport);
      expect(position.left).toBeGreaterThanOrEqual(16);
      expect(position.left + width).toBeLessThanOrEqual(viewport - 16);
      expect(position.top).toBe(72);
    }
});

test('a panel opened from a bar at the bottom of the screen stands above it', () => {
  expect(panelPlace({ left: 20, top: 72 }, 20, 720)).toEqual({ style: { left: 20, top: 72 }, taken: 72 });
  expect(panelPlace({ left: 20, top: 725 }, 692, 720)).toEqual({ style: { left: 20, bottom: 36 }, taken: 36 });
});

test('popup and full Tasks page use the same record aggregation and rendered view', async () => {
  const page = await Bun.file(new URL('../modules/tasks/pages/tasks.tsx', import.meta.url)).text();
  const trigger = await Bun.file(new URL('./desktop-task-link.tsx', import.meta.url)).text();
  const popover = await Bun.file(new URL('./desktop-task-popover.tsx', import.meta.url)).text();
  const panel = await Bun.file(new URL('./desktop-task-panel.tsx', import.meta.url)).text();
  expect(page).toContain('<DesktopTaskPanel');
  expect(trigger).toContain('<DesktopTaskPopoverContent');
  expect(popover).toContain('<DesktopTaskPanel');
  expect(panel).toContain('<SourceRestoreRequests requestId=');
  expect(trigger).toContain('modal={false}');
});

test('filters sit below the activity summary and retain collapsed controls outside the keyboard order', () => {
  const markup = render();
  const summary = markup.indexOf('class="task-centre-summary"');
  const filters = markup.indexOf('class="task-centre-filter-bar"');
  expect(summary).toBeGreaterThan(-1);
  expect(filters).toBeGreaterThan(summary);
  expect(markup).toMatch(/aria-hidden="true" inert=""><div class="task-centre-disclosure-content"><div class="task-centre-filters">/);
});

test('an address opens the details of one operation, and never calls it gone before the history is read', () => {
  const record = task('failed');
  expect(render({ tasks: [record], surface: 'page', initialTask: `app:${record.id}` })).toContain('task-centre-detail-title');
  expect(render({ loading: true, surface: 'page', initialTask: 'app:old' })).not.toContain('Record no longer available');
  expect(render({ surface: 'page', initialTask: 'app:old' })).toContain('Record no longer available');
});
