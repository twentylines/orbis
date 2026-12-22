import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { SystemUpdateProgress, UpdateRequestError } from './system-update-progress';

test('running jobs show indeterminate progress and preserve real output without fabricating completion', () => {
  const html = renderToStaticMarkup(
    <SystemUpdateProgress
      job={{
        id: 'one',
        state: 'running',
        operationCount: 3,
        message: 'Unpacking packages',
        output: { text: 'real apt output', bytes: 15, truncated: false, updatedAt: null },
      }}
    />,
  );
  expect(html).toContain('Installing system updates');
  expect(html).not.toContain('host-job-icon');
  expect(html).toContain('host-job-detail');
  expect(html).toMatch(/<progress[^>]*><\/progress>/);
  expect(html).not.toMatch(/<progress[^>]*value=/);
  expect(html).toContain('real apt output');
  expect(html).not.toContain('Waiting for output');
  expect(html).not.toContain('Planned changes');
  expect(html).toContain('3 changes');
  expect(html).toContain('View live output');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('data-expanded="false" inert=""');
});

test('a completed index refresh never claims packages were installed and the expanded history has no second disclosure', () => {
  const html = renderToStaticMarkup(
    <SystemUpdateProgress job={{ id: 'one', kind: 'refresh', state: 'complete', message: 'APT refreshed the package lists.' }} />,
  );
  expect(html).toContain('Update check complete');
  expect(html).not.toContain('host-job-icon');
  expect(html).not.toContain('System update complete');
  expect(html).not.toContain('<progress');
  expect(html).toContain('role="log"');
  expect(html).not.toContain('host-job-toggle');
});

test('the exact capture interlock gets a recovery destination while other failures remain distinct', () => {
  const capture = renderToStaticMarkup(
    <MemoryRouter>
      <UpdateRequestError error={new Error('a protected controller capture requires completion or explicit reconciliation')} />
    </MemoryRouter>,
  );
  expect(capture).toContain('/settings?tab=time-machine');
  expect(capture).toContain('A Time Machine capture is holding system changes.');
  const other = renderToStaticMarkup(
    <MemoryRouter>
      <UpdateRequestError error={new Error('APT candidate changed')} />
    </MemoryRouter>,
  );
  expect(other).not.toContain('APT candidate changed');
  expect(other).toContain('Check for updates again before continuing.');
  expect(other).not.toContain('Time Machine');
  const removals = renderToStaticMarkup(
    <MemoryRouter>
      <UpdateRequestError error={new Error('The transaction requires removals or unsupported changes. Review updates locally.')} />
    </MemoryRouter>,
  );
  expect(removals).toContain('This update requires removing or replacing packages.');
});
