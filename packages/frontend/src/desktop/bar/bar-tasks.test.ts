import type { TaskRecord } from '@runtipi/common/schemas';
import { expect, it } from 'vitest';
import type { DesktopActivity } from '../desktop-activity-state';
import { followBarTasks, nothingFollowed, percentOf } from './bar-tasks';

const names = new Map([['immich:store', 'Immich']]);
const task = (id: string, status: string, appUrn = 'immich:store') =>
  ({
    id,
    appUrn,
    action: 'update',
    status,
    phase: 'pulling_images',
    createdAt: '',
    updatedAt: '',
    startedAt: '',
    finishedAt: null,
  }) as unknown as TaskRecord;
const group = (ids: string[]) =>
  [
    { items: ids.map((id) => ({ kind: 'app', id, appUrn: 'immich:store', title: 'Updating Immich', detail: '', state: 'running' })) },
  ] as unknown as DesktopActivity[];
const reading = (tasks: TaskRecord[], running: string[]) => ({ tasks, names, groups: group(running), system: [] });

it('says what runs, and gives no share as long as nobody knows one', () => {
  const { running } = followBarTasks(nothingFollowed, reading([task('a', 'running')], ['a']));
  expect(running).toMatchObject([{ id: 'a', text: 'Downloading Immich', tone: 'running', urn: 'immich:store' }]);
  expect(percentOf(running[0]?.value)).toBeUndefined();
});

it('reads how far Orbis itself has downloaded', () => {
  const groups = [
    { items: [{ kind: 'core', id: 'core', title: 'Updating Orbis', detail: '', state: 'downloading' }] },
  ] as unknown as DesktopActivity[];
  const { running } = followBarTasks(nothingFollowed, {
    tasks: [],
    names,
    groups,
    system: [],
    download: { currentBytes: 42, totalBytes: 100 } as never,
  });
  expect(percentOf(running[0]?.value)).toBe('42%');
});

it('shows a good end once, and keeps a failure until somebody saw it', () => {
  const before = followBarTasks(nothingFollowed, reading([task('a', 'running')], ['a']));
  expect(followBarTasks(before, reading([task('a', 'succeeded')], [])).done).toMatchObject({ id: 'a', tone: 'done' });
  const failed = followBarTasks(before, reading([task('a', 'failed')], []));
  expect(failed).toMatchObject({ done: null, failed: [{ id: 'a', tone: 'failed' }] });
  expect(followBarTasks(failed, reading([task('a', 'failed')], []))).toBe(failed);
});

it('says nothing about work that ended before it was followed, or that disappears', () => {
  expect(followBarTasks(nothingFollowed, reading([task('a', 'failed')], []))).toBe(nothingFollowed);
  const before = followBarTasks(nothingFollowed, reading([task('a', 'running')], ['a']));
  expect(followBarTasks(before, reading([], []))).toMatchObject({ running: [], failed: [], done: null });
});

it('keeps the first task first, and counts those that ended together', () => {
  const one = followBarTasks(nothingFollowed, reading([task('a', 'running')], ['a']));
  const two = followBarTasks(one, reading([task('b', 'running'), task('a', 'running')], ['b', 'a']));
  expect(two.running.map(({ id }) => id)).toEqual(['a', 'b']);
  expect(followBarTasks(two, reading([task('b', 'succeeded'), task('a', 'succeeded')], [])).done?.text).toBe('2 tasks finished');
});

it('forgets a failure when the same app is worked on again', () => {
  const before = followBarTasks(nothingFollowed, reading([task('a', 'running')], ['a']));
  const failed = followBarTasks(before, reading([task('a', 'failed')], []));
  expect(followBarTasks(failed, reading([task('b', 'running')], ['b'])).failed).toEqual([]);
});

it('opens a drive self-test where drive health is', () => {
  const groups = [
    { percentage: 40, items: [{ kind: 'drives', id: 'sda', title: 'Testing sda', detail: '', state: 'running' }] },
  ] as unknown as DesktopActivity[];
  const { running } = followBarTasks(nothingFollowed, { tasks: [], names, groups, system: [] });
  expect(running[0]?.path).toBe('/monitor?section=drives');
});
