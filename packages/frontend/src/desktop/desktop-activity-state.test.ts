/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';
import type { TaskRecord } from '@runtipi/common/schemas';
import { desktopActivity, desktopActivityGroups } from './desktop-activity-state';
import { advanceCoreUpdate } from './core-update-state';
const task = (id: string, urn: string, action: TaskRecord['action'] = 'update', status: TaskRecord['status'] = 'running', time = 1): TaskRecord => ({
  id,
  appUrn: urn as TaskRecord['appUrn'],
  action,
  status,
  createdAt: new Date(time * 1000).toISOString(),
  updatedAt: new Date(time * 1000).toISOString(),
  startedAt: null,
  finishedAt: null,
});
const names = new Map([
  ['photos:store', 'Photos'],
  ['media:store', 'Media'],
]);
test('simultaneous categories retain independent summaries and exclude completed history', () => {
  const groups = desktopActivityGroups(
    [task('a', 'photos:store', 'install'), task('b', 'media:store', 'update'), task('old', 'media:store', 'backup', 'succeeded')],
    names,
    null,
    { id: 'apt', state: 'running' },
    [{ id: 'review', target: 'v0.1.0-beta.110', operation: 'downgrade' }],
  );
  expect(groups.map((group) => group.category)).toEqual(['system', 'compatibility', 'app:install', 'app:update']);
  expect(groups.map((group) => group.count)).toEqual([1, 1, 1, 1]);
  expect(groups.find((group) => group.category === 'app:install')?.title).toBe('Installing');
});

test('a background Time Machine capture has a separate pill alongside app operations', () => {
  const groups = desktopActivityGroups([task('app', 'photos:store')], names, null, null, [], {
    id: 'capture',
    title: 'Capturing',
    detail: 'Time Machine',
    stage: 'Saving Docker images',
    percentage: 40,
  });
  expect(groups.map((group) => group.category)).toEqual(['time-machine', 'app:update']);
  expect(groups[0]).toMatchObject({ kind: 'time-machine', percentage: 40, count: 1 });
  expect(groups[0]?.items[0]?.detail).toBe('Saving Docker images');
});
describe('dock activity describes actual active work', () => {
  test('completed history does not create an ongoing task', () => {
    expect(desktopActivity([task('old', 'photos:store', 'update', 'succeeded')], names, null, null)).toBeNull();
  });
  test('one app shows its actual name and icon source', () => {
    const value = desktopActivity([task('a', 'photos:store')], names, null, null);
    expect(value).toMatchObject({ title: 'Updating', detail: 'Photos', appUrn: 'photos:store', count: 1 });
  });
  test('installation keeps the complete app name on its own line without inventing progress', () => {
    const value = desktopActivity(
      [{ ...task('a', 'actual:store', 'install'), displayName: 'Actual Budget for household and family' }],
      names,
      null,
      null,
    );
    expect(value).toMatchObject({ title: 'Installing', detail: 'Actual Budget for household and family' });
    expect(value?.title).not.toContain('%');
    expect(value?.items[0]).toMatchObject({ title: 'Installing Actual Budget for household and family', detail: 'In progress' });
  });
  test('batch label counts distinct apps while detail retains every operation', () => {
    const value = desktopActivity([task('a', 'photos:store'), task('b', 'media:store'), task('c', 'photos:store')], names, null, null);
    expect(value).toMatchObject({ title: 'Updating', detail: '2 apps · 3 operations', appUrn: undefined, count: 3 });
    expect(value?.items).toHaveLength(3);
  });
  test('latest action determines summary without calling unrelated operations updates', () => {
    const value = desktopActivity([task('a', 'photos:store'), task('b', 'media:store', 'backup', 'running', 2)], names, null, null);
    expect(value).toMatchObject({ title: 'Backing up', detail: 'Media' });
    expect(value?.count).toBe(2);
  });
  test('queued work is identified and completed packages are excluded', () => {
    const value = desktopActivity([task('a', 'photos:store', 'install', 'queued')], names, null, {
      id: 'past',
      state: 'complete',
      operationCount: 3,
    });
    expect(value).toMatchObject({ title: 'Installing', detail: 'Photos', count: 1 });
    expect(value?.items[0]).toMatchObject({ detail: 'Queued', state: 'queued' });
  });
  test('system package operation counts remain separate from app counts', () => {
    const value = desktopActivity([task('a', 'photos:store')], names, null, { id: 'apt', state: 'running', operationCount: 7 });
    expect(value).toMatchObject({ title: 'Updating', detail: '7 system packages', kind: 'packages', count: 2 });
  });
  test('package list refresh is distinct from an installation in the tasks pill', () => {
    const value = desktopActivity([], names, null, { id: 'refresh', kind: 'refresh', state: 'running' });
    expect(value).toMatchObject({ title: 'Refreshing', detail: 'System package lists', kind: 'packages', count: 1 });
    expect(value?.items[0]?.title).toBe('Refreshing package lists');
  });
  test('drive health tool installation is described separately from system package updates', () => {
    const value = desktopActivity([], names, null, { id: 'smart', kind: 'smart-tools', state: 'running' });
    expect(value).toMatchObject({ title: 'Installing', detail: 'Drive health tools', kind: 'packages', count: 1 });
    expect(value?.items[0]?.title).toBe('Installing drive health tools');
  });
  test('an accepted Orbis update remains visible when its progress connection is interrupted', () => {
    const id = 'd8b4a1ec-f912-4e14-8e20-58d2754a0130';
    const watch = advanceCoreUpdate(advanceCoreUpdate(null, { type: 'accepted', id, targetTag: 'v0.1.0-beta.79' }), { type: 'unavailable' });
    const activity = desktopActivity([], names, watch, null);
    expect(activity).toMatchObject({ title: 'Reconnecting', detail: 'Orbis 0.1.0 beta 79', kind: 'core', count: 1 });
    expect(activity?.items[0]).toMatchObject({ title: 'Reconnecting', detail: '0.1.0 beta 79 · Last reported: Preparing update' });
  });
});

test('compatibility reviews appear in the tasks pill without creating an app operation', () => {
  const result = desktopActivity([], new Map(), null, null, [{ id: 'review-1', target: 'v0.1.0-beta.91', operation: 'downgrade' }]);
  expect(result?.title).toBe('Checking');
  expect(result?.detail).toBe('0.1.0 beta 91');
  expect(result?.items[0]?.kind).toBe('core');
  expect(desktopActivity([], new Map(), null, null, [])).toBeNull();
});

test('the compact Orbis pill keeps the exact target release while the flyout retains progress', () => {
  const watch = advanceCoreUpdate(null, { type: 'accepted', id: 'd8b4a1ec-f912-4e14-8e20-58d2754a0130', targetTag: 'v1.1.3' });
  const activity = desktopActivity([], names, watch, null);
  expect(activity).toMatchObject({ title: 'Preparing update', detail: 'Orbis 1.1.3' });
  expect(activity?.items[0]?.detail).toBe(`1.1.3 · ${watch?.message}`);
});

test('one Orbis activity pill covers review, preflight, accepted progress and failed request cleanup', () => {
  const review = { id: 'review', target: 'v1.1.3', operation: 'update' };
  const apply = { ...review, id: 'apply', applying: true };
  const active = advanceCoreUpdate(null, { type: 'accepted', id: 'd8b4a1ec-f912-4e14-8e20-58d2754a0130', targetTag: review.target });
  expect(desktopActivityGroups([], names, null, null, [review])).toMatchObject([
    { category: 'orbis', title: 'Initialising update', detail: 'Orbis 1.1.3', items: [{ id: review.id, detail: 'Checking release compatibility' }] },
  ]);
  expect(desktopActivityGroups([], names, null, null, [review, apply])).toMatchObject([
    { category: 'orbis', title: 'Initialising update', items: [{ id: apply.id, detail: 'Checking the release and update readiness' }] },
  ]);
  expect(desktopActivityGroups([], names, active, null, [apply])).toMatchObject([
    { category: 'orbis', title: 'Preparing update', items: [{ id: active?.id, detail: `1.1.3 · ${active?.message}` }] },
  ]);
  expect(desktopActivityGroups([], names, null, null)).toEqual([]);
});

test('drive pill follows reported progress and separates simultaneous self-tests', () => {
  const drive = { key: 'a', title: 'Self-test · sda', status: '10% complete', completed: 10 };
  const group = (drives: (typeof drive)[]) => desktopActivityGroups([], new Map(), null, null, [], null, [], drives)[0];
  expect(group([drive])).toMatchObject({ category: 'drives', detail: '10% complete', percentage: 10 });
  expect(group([drive, { ...drive, key: 'b', completed: 42 }])).toMatchObject({ count: 2, percentage: undefined });
  expect(group([])).toBeUndefined();
});
