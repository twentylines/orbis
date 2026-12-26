import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import { approval } from '../../assistant/assistant-approval';
import { ToolError } from '../agent-input';
import { deskWorld } from './desk-world';

type Values = Record<string, unknown>;
const now = Date.parse('2026-12-23T11:00:00Z');
const at = (text: string) => Date.parse(`${text}+01:00`);
const immich = { urn: 'immich:orbis', complete: true, bytes: 2.5e9 };
const jellyfin = { urn: 'jellyfin:orbis', complete: false, bytes: 1e8 };
const moments = [
  { id: 'today-1', at: at('2026-12-23T02:00:00'), why: 'schedule', whole: true, addedBytes: 5e6, apps: [jellyfin, immich] },
  { id: 'yest-2', at: at('2026-12-22T18:30:00'), why: 'hand', whole: true, addedBytes: 4e6, apps: [jellyfin, immich] },
  { id: 'yest-1', at: at('2026-12-22T00:30:00'), why: 'schedule', whole: true, addedBytes: 3e6, apps: [immich] },
  {
    id: 'old-1',
    at: at('2026-12-10T02:00:00'),
    why: 'schedule',
    whole: true,
    addedBytes: 1e9,
    apps: [immich, { urn: 'gone:orbis', complete: true, bytes: 5 }],
  },
];
let desk: Awaited<ReturnType<typeof deskWorld>>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now });
  desk = await deskWorld();
  desk.lane.moments = moments;
  const file = {
    app: 'immich:orbis',
    name: 'report.pdf',
    path: 'data/docs/report.pdf',
    kind: 'file',
    size: 1234,
    changed: at('2026-12-20T10:00:00'),
  };
  desk.files.push(
    { ...file, moment: 'today-1' },
    { ...file, moment: 'yest-2' },
    { ...file, moment: 'yest-2', name: 'data', path: 'data', kind: 'folder' },
    { ...file, moment: 'old-1', size: 99 },
  );
});
afterEach(async () => {
  vi.useRealTimers();
  await desk.clean();
});

it('says how the backups are doing, in the clock of the server', async () => {
  desk.lane.place.sameDisk = true;
  desk.lane.keySaved = false;
  const state = await desk.use('get_memory_lane', { app: 'immich', limit: 1 });
  expect(state).toMatchObject({
    server_time: 'wed 2026-12-23 12:00',
    schedule: 'Off',
    last: 'wed 2026-12-23 02:00',
    free_space: '500 GB',
    moments_kept: 4,
    with_this_app: 4,
    moments: [{ moment: 'today-1', why: 'by the schedule', apps: ['Jellyfin (incomplete)', 'Immich'] }],
    put_back_the_latest: { run_orbis_action: { action: 'memory_lane_restore_app', body: { moment: 'today-1', app: 'immich:orbis' } } },
  });
  expect(String(state.recovery_key)).toContain('Memory Lane');
  expect(String(state.same_disk_as_the_apps)).toContain('another disk');
});

it('shows what was in the backup of a day, and names the nearest one when there is none', async () => {
  expect(await desk.use('browse_memory_lane', { when: 'yesterday', app: 'Immich' })).toMatchObject({
    moment: 'yest-2',
    size: '2.5 GB',
    items: [{ name: 'data', kind: 'folder' }],
    put_back: { run_orbis_action: { body: { moment: 'yest-2', app: 'immich:orbis' } } },
  });
  expect(await desk.use('browse_memory_lane', { when: 'yesterday', app: 'Immich', folder: '/data/docs/' })).toMatchObject({
    items: [{ name: 'report.pdf', size: '1.2 KB' }],
    put_back: { run_orbis_action: { body: { path: 'data/docs' } } },
  });
  expect(await desk.use('browse_memory_lane', { when: '2026-12-22 12:00' })).toMatchObject({ moment: 'yest-1', apps: [{ name: 'Immich' }] });
  expect(await desk.use('browse_memory_lane', { when: '2026-12-10', app: 'gone' })).toMatchObject({ app: 'gone:orbis' });
  await expect(desk.use('browse_memory_lane', { when: '2026-12-15' })).rejects.toThrow(
    /before is thu 2026-12-10 02:00, moment old-1.*after is tue 2026-12-22 00:30, moment yest-1/,
  );
  await expect(desk.use('browse_memory_lane', { when: 'last tuesday' })).rejects.toThrow('YYYY-MM-DD');
  await expect(desk.use('browse_memory_lane', { app: 'vault' })).rejects.toThrow('back_up_to_memory_lane');
});

it('finds a file over many moments once, and says how to put it back', async () => {
  const found = await desk.use('search_memory_lane', { name: 'report.pdf', days: 14 });
  expect(found).toMatchObject({ searched_moments: 4, of: 4 });
  expect(found.files).toEqual([
    expect.objectContaining({
      newest: { moment: 'today-1', made: 'wed 2026-12-23 02:00' },
      oldest: 'tue 2026-12-22 18:30',
      in_moments: 2,
      put_back: {
        run_orbis_action: { action: 'memory_lane_restore_app', body: { moment: 'today-1', app: 'immich:orbis', path: 'data/docs/report.pdf' } },
      },
    }),
    expect.objectContaining({ size: '99 B', in_moments: 1 }),
  ]);
  expect(await desk.use('search_memory_lane', { name: 'nothing.txt' })).toMatchObject({
    files: [],
    message: expect.stringContaining('shorter part'),
  });
  desk.api.post = vi.fn(async (_route, _params, body) => {
    expect(body).toMatchObject({ app: 'immich:orbis' });
    return { items: [], more: true };
  });
  expect(await desk.use('search_memory_lane', { name: 'report', app: 'immich' })).toMatchObject({
    incomplete: true,
    message: expect.stringContaining('incomplete'),
  });
  await expect(desk.use('search_memory_lane', { name: 'a/b' })).rejects.toThrow('without folders');
});

it('backs up now, once at a time, and says what helps when it cannot', async () => {
  for (const { app } of desk.world.installed) app.status = 'stopped';
  const plan = await desk.plan('back_up_to_memory_lane');
  const card = await approval('one', { tool: 'back_up_to_memory_lane', input: {}, plan, era: 'test' }, fromPartial({}), desk.api);
  expect(card.approval?.effects).toMatchObject({ downtime: true, warnings: expect.arrayContaining(['All running apps stop during the backup.']) });
  expect((await desk.plan('back_up_to_memory_lane')).effects).toContainEqual({ label: 'Last backup', value: 'wed 2026-12-23 02:00' });
  expect(await desk.use('back_up_to_memory_lane')).toMatchObject({ verified: true, jobId: 'run-1', state: 'running' });
  await expect(desk.use('back_up_to_memory_lane')).rejects.toThrow(/already making a moment.*get_memory_lane/);
  expect(await desk.use('get_memory_lane')).toMatchObject({
    working_on: { cancel: { run_orbis_action: { action: 'memory_lane_cancel', params: { id: 'run-1' } } } },
  });
  desk.lane.run = null;
  for (const [change, tool] of [
    [{ place: { ...desk.lane.place, state: 'away' } }, 'memory_lane_place'],
    [{ place: { ...desk.lane.place, state: 'full' } }, 'memory_lane_forget'],
    [{ locked: true }, 'memory_lane_unlock'],
  ] as [Values, string][]) {
    Object.assign(desk.lane, change);
    await expect(desk.use('back_up_to_memory_lane')).rejects.toThrow(tool);
  }
});

it('changes only the named part of the schedule and can be set back', async () => {
  expect((await desk.plan('schedule_memory_lane', { every: 'day', time: '02:00' })).effects[0]?.value).toBe('Off → Every day at 02:00');
  expect(await desk.use('schedule_memory_lane', { every: 'day', time: '02:00' })).toMatchObject({
    verified: true,
    current: 'Every day at 02:00',
    undo: { tool: 'schedule_memory_lane', arguments: { every: 'never', time: '03:00' } },
  });
  expect(await desk.use('schedule_memory_lane', { weekday: 'sunday' })).toMatchObject({ current: 'Every Sunday at 02:00' });
  desk.writes.length = 0;
  expect(await desk.use('schedule_memory_lane', { weekday: 'sunday' })).toMatchObject({ verified: true });
  expect(desk.writes).toHaveLength(1);
  await expect(desk.use('schedule_memory_lane', { every: 'day', weekday: 'monday' })).rejects.toThrow('every week');
  await expect(desk.use('schedule_memory_lane', { time: '25:00' })).rejects.toThrow();
  await expect(desk.use('schedule_memory_lane')).rejects.toThrow('every, time or weekday');
});

it('puts an app or one file back only after the check that the person saw', async () => {
  const body = { moment: 'yest-2', app: 'immich:orbis', path: 'data/docs/report.pdf' };
  const { effects } = await desk.plan('run_orbis_action', { action: 'memory_lane_restore_app', body });
  expect(effects).toEqual(
    expect.arrayContaining([
      { label: 'From', value: 'tue 2026-12-22 18:30' },
      { label: 'Is replaced', value: 'data/docs/report.pdf in Immich' },
      { label: 'Safety copy', value: 'What is there now is kept in a moment first' },
    ]),
  );
  expect(await desk.use('run_orbis_action', { action: 'memory_lane_restore_app', body })).toMatchObject({ jobId: 'back-1', state: 'running' });
  expect(await desk.use('get_memory_lane')).toMatchObject({
    putting_back: { cancel: { run_orbis_action: { action: 'cancel_system_restore', params: { id: 'back-1' } } } },
  });
});

it('says plainly on the card when nothing can bring the data back', async () => {
  const body = { moment: 'yest-2', app: 'immich:orbis' };
  const input = { action: 'memory_lane_restore_app', body };
  const card = async (sent: Values) => {
    const plan = await desk.plan('run_orbis_action', sent);
    return approval('one', { tool: 'run_orbis_action', input: sent, plan, era: 'test' }, fromPartial({}), desk.api);
  };
  const { effects } = (await card(input)).approval ?? {};
  expect(effects?.warnings.join(' ')).not.toContain('no way back');
  const post = desk.api.post;
  desk.api.post = async (...sent) => ({ ...((await post(...sent)) as Values), withoutSafety: true });
  await expect(card(input)).rejects.toThrow('acceptWithoutSafety');
  const unsafe = await card({ ...input, body: { ...body, acceptWithoutSafety: true } });
  expect(unsafe.approval?.effects.warnings).toContain(
    'There is no way back. Orbis cannot make a safety copy, so what is there now is lost for good.',
  );
  expect(unsafe).toMatchObject({ destructive: true });
});

it('keeps the reason of the server and adds the next step', async () => {
  desk.api.post = () => Promise.reject(new ToolError('The disk is busy.'));
  await expect(desk.use('schedule_memory_lane', { every: 'day' })).rejects.toThrow('The disk is busy. get_memory_lane shows');
  await expect(desk.use('browse_memory_lane', { app: 'immich' })).rejects.toThrow('The disk is busy. get_memory_lane shows');
});

it('finds anything on the server by name', async () => {
  expect(await desk.use('search_orbis', { text: 'photo' })).toMatchObject({
    docker_apps: [{ name: 'photo-sorter' }],
    in_the_store: [{ app: 'photoprism:orbis', next: 'install_app' }],
  });
  expect(await desk.use('search_orbis', { text: 'immich' })).toMatchObject({ apps: [{ app: 'immich:orbis', next: 'get_app' }] });
  desk.world.answers['/links'] = undefined;
  expect(await desk.use('search_orbis', { text: 'disks' })).toMatchObject({
    widgets: [{ widget: 'disks' }],
    not_searched: expect.stringContaining('links'),
  });
});
