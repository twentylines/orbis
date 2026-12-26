import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deskWorld } from './desk-world';

type Values = Record<string, unknown>;
type Desk = Awaited<ReturnType<typeof deskWorld>>;
type Task = { asked: string; steps: [tool: string, input: Values][]; refused?: RegExp; ends: (desk: Desk, answers: Values[]) => unknown };

const now = Date.parse('2026-12-23T11:00:00Z');
const day = 24 * 60 * 60_000;
const saved = [{ urn: 'immich:orbis', complete: true, bytes: 2.5e9 }];
const moment = (id: string, ago: number) => ({ id, at: now - ago * day, why: 'schedule', whole: true, addedBytes: 1e6, apps: saved });
const homeOf = async (desk: Desk) =>
  ((await desk.use('get_home')).on_home as { name: string; size: string }[]).map(({ name, size }) => `${name} ${size}`);
const pins = async (desk: Desk) => ((await desk.use('get_home')).pinned_apps as { name: string }[]).map(({ name }) => name);
const windowOf = async (desk: Desk) => (await desk.preferences.read(1)).appLaunch?.apps['jellyfin:orbis'];

/** What a person asks, the calls that a good answer makes from the descriptions alone, and what is true afterwards. */
const tasks: Task[] = [
  {
    asked: 'Open Jellyfin windows at 1200x800',
    steps: [['change_windows', { window: 'Jellyfin', width: 1200, height: 800 }]],
    ends: async (desk) => expect(await windowOf(desk)).toMatchObject({ mode: 'window', bounds: { width: 1200, height: 800 } }),
  },
  {
    asked: 'Put the AI usage widget next to storage at small size',
    steps: [
      ['change_home', { changes: [{ item: 'storage', size: 'medium' }] }],
      ['change_home', { changes: [{ item: 'AI usage', size: 'small', after: 'storage' }] }],
    ],
    ends: async (desk) => expect((await homeOf(desk)).slice(-2)).toEqual(['Disks medium', 'AI usage small']),
  },
  {
    asked: 'Add a CPU readout to the top bar',
    steps: [['change_bars', { add: 'CPU' }]],
    refused: /cannot show widgets.*change_home/,
    ends: (desk) => expect(desk.writes).toEqual([]),
  },
  {
    asked: 'Remove the clock from the bar',
    steps: [['change_bars', { remove: 'clock' }]],
    refused: /There is no "clock" in the bars/,
    ends: (desk) => expect(desk.writes).toEqual([]),
  },
  {
    asked: 'Set my wallpaper to Ocean',
    steps: [['set_wallpaper', { picture: 'ocean' }]],
    ends: async (desk) => expect((await desk.use('get_desktop', { show: ['wallpaper'] })).wallpaper).toMatchObject({ picture: 'ocean' }),
  },
  {
    asked: 'Back up now',
    steps: [['back_up_to_memory_lane', {}]],
    ends: (desk) => expect(desk.lane.run).toMatchObject({ status: 'running' }),
  },
  {
    asked: 'Back up every night at 2',
    steps: [['schedule_memory_lane', { every: 'day', time: '02:00' }]],
    ends: (desk) => expect(desk.lane.schedule).toMatchObject({ every: 'day', hour: 2, minute: 0 }),
  },
  {
    asked: "What was in yesterday's backup of Immich",
    steps: [['browse_memory_lane', { when: 'yesterday', app: 'Immich' }]],
    ends: (_desk, [answer]) => expect(answer).toMatchObject({ moment: 'one', items: [{ name: 'data' }] }),
  },
  {
    asked: "Find report.pdf in last week's moments",
    steps: [['search_memory_lane', { name: 'report.pdf', days: 14 }]],
    ends: (_desk, [answer]) => expect(answer).toMatchObject({ files: [{ app: 'immich:orbis', in_moments: 2 }] }),
  },
  {
    asked: 'Put back Immich from yesterday',
    steps: [
      ['get_memory_lane', { app: 'Immich' }],
      ['run_orbis_action', { action: 'memory_lane_restore_app', body: { moment: 'one', app: 'immich:orbis' } }],
    ],
    ends: (desk) => {
      expect(desk.writes).toEqual(['/system-backups/history/check', '/system-backups/history/back']);
      expect(desk.lane.restore).toMatchObject({ app: 'immich:orbis', moment: 'one' });
    },
  },
  {
    asked: "What's on my Home screen",
    steps: [['get_home', {}]],
    ends: (_desk, [answer]) => expect(JSON.stringify(answer)).toContain('System status'),
  },
  {
    asked: 'Make it like it was before',
    steps: [
      ['set_wallpaper', { picture: 'ocean' }],
      ['undo', {}],
    ],
    ends: async (desk) => expect((await desk.use('get_desktop', { show: ['wallpaper'] })).wallpaper).toMatchObject({ picture: 'match-colours' }),
  },
  {
    asked: 'Set the wallpaper to Ocean, again',
    steps: [
      ['set_wallpaper', { picture: 'ocean' }],
      ['set_wallpaper', { picture: 'ocean' }],
    ],
    ends: (desk, answers) => {
      expect(desk.writes).toHaveLength(2);
      expect(String(answers[1]?.message)).toContain('saved again');
    },
  },
  {
    asked: 'Make Jellyfin open full screen, put it on Home next to Immich, and back it up tonight',
    steps: [
      ['change_home', { changes: [{ item: 'Immich' }] }],
      ['change_windows', { window: 'Jellyfin', opens: 'maximized' }],
      ['change_home', { changes: [{ item: 'Jellyfin', after: 'Immich' }] }],
      ['schedule_memory_lane', { every: 'day' }],
    ],
    ends: async (desk) => {
      expect(await windowOf(desk)).toMatchObject({ bounds: { width: 8192, height: 8192 } });
      expect(await pins(desk)).toEqual(['Immich', 'Jellyfin']);
      expect(desk.lane.schedule.every).toBe('day');
    },
  },
];

let desk: Desk;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now });
  desk = await deskWorld();
  desk.lane.moments = [moment('one', 1), moment('five', 5)];
  const file = { app: 'immich:orbis', name: 'report.pdf', path: 'data/report.pdf', kind: 'file', size: 10, changed: now - 9 * day };
  desk.files.push({ ...file, moment: 'one' }, { ...file, moment: 'five' }, { ...file, moment: 'one', name: 'data', path: 'data', kind: 'folder' });
});
afterEach(async () => {
  vi.useRealTimers();
  await desk.clean();
});

it.each(tasks)('$asked', async ({ steps, refused, ends }) => {
  const answers: Values[] = [];
  for (const [tool, input] of steps) {
    if (refused) await expect(desk.use(tool, input)).rejects.toThrow(refused);
    else answers.push(tool === 'undo' ? await desk.undo(answers.at(-1) ?? {}) : await desk.use(tool, input));
  }
  for (const answer of answers) {
    expect(answer.verified).not.toBe(false);
    expect(JSON.stringify(answer).length).toBeLessThan(4000);
  }
  await ends(desk, answers);
});

it('uses an uploaded picture at once and lets go of a removed one', async () => {
  Object.assign(desk.world.answers, {
    'POST /api/desktop-preferences/wallpaper': {},
    'DELETE /api/desktop-preferences/wallpaper': {},
  });
  desk.world.picture = 'a'.repeat(64);
  const base64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const uploaded = await desk.use('run_orbis_action', { action: 'upload_wallpaper', body: { name: 'sea.png', base64 } });
  expect(uploaded).toMatchObject({ verified: true, undo: { tool: 'save_desktop_preferences' } });
  expect((await desk.use('get_desktop', { show: ['wallpaper'] })).wallpaper).toMatchObject({ picture: 'uploaded' });
  desk.world.picture = undefined;
  expect(await desk.use('run_orbis_action', { action: 'remove_wallpaper' })).toMatchObject({ verified: true });
  expect((await desk.use('get_desktop', { show: ['wallpaper'] })).wallpaper).toMatchObject({ picture: 'stone' });
});
