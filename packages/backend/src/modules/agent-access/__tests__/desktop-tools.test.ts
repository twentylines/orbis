import { installedId } from '../agent-tools';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { app, deskWorld } from './desk-world';

let desk: Awaited<ReturnType<typeof deskWorld>>;
beforeEach(async () => {
  desk = await deskWorld();
});
afterEach(() => desk.clean());

const launch = async () => (await desk.preferences.read(1)).appLaunch?.apps;
const home = async () =>
  ((await desk.use('get_home')).on_home as { name: string; size: string; id?: string }[]).map(({ name, size }) => `${name} ${size}`);

it('opens Jellyfin windows at the size that was asked for, and says what is there now', async () => {
  const plan = await desk.plan('change_windows', { window: 'Jellyfin', width: 1200, height: 800 });
  expect(plan.effects[0]).toEqual({
    label: 'Jellyfin open',
    value: 'As all apps → Window of 1200 × 800, 360 from the left and 140 from the top',
    drawn: true,
  });
  expect(plan.look?.windows).toMatchObject({
    screen: { width: 1920, height: 1080 },
    after: [{ app: null }, { app: 'jellyfin:orbis', bounds: { width: 1200, height: 800 } }],
  });
  expect(await desk.use('change_windows', { window: 'jellyfin', width: 1200, height: 800 })).toMatchObject({
    verified: true,
    changed: true,
    now: [expect.stringContaining('1200 × 800')],
    undo: { tool: 'save_desktop_preferences', arguments: { undo: true, clear: [['appLaunch', 'apps', 'jellyfin:orbis']] } },
  });
  expect(await launch()).toEqual({ 'jellyfin:orbis': { mode: 'window', bounds: { x: 360, y: 140, width: 1200, height: 800 } } });
});

it('keeps the rest of a window, and saves the same value again instead of refusing it', async () => {
  await desk.use('change_windows', { window: 'jellyfin', width: 1200, height: 800, x: 10, y: 20 });
  await desk.use('change_windows', { window: 'jellyfin', height: 700 });
  expect((await launch())?.['jellyfin:orbis']?.bounds).toEqual({ x: 10, y: 20, width: 1200, height: 700 });
  desk.writes.length = 0;
  expect(await desk.use('change_windows', { window: 'jellyfin', height: 700 })).toMatchObject({
    verified: true,
    changed: false,
    message: expect.stringContaining('saved again'),
  });
  expect(desk.writes).toEqual(['/desktop-preferences']);
  await desk.use('change_windows', { window: 'jellyfin', opens: 'default', reset: true });
  expect(await launch()).toEqual({});
});

it('gives one app a window while all others stay in tabs', async () => {
  await desk.use('change_windows', { opens: 'tab' });
  const { note } = await desk.use('change_windows', { window: 'immich', opens: 'maximized' });
  expect(note).toContain('Jellyfin, Vaultwarden still do');
  const saved = await desk.preferences.read(1);
  expect(saved.appLaunch).toEqual({
    mode: 'window',
    apps: {
      'jellyfin:orbis': { mode: 'tab' },
      'vault:orbis': { mode: 'tab' },
      'immich:orbis': { mode: 'window', bounds: { x: 0, y: 0, width: 8192, height: 8192 } },
    },
  });
  expect((await desk.use('get_desktop', { show: ['windows'] })).windows).toMatchObject({
    all_apps_open: 'window',
    apps_with_their_own: expect.arrayContaining([{ app: 'immich:orbis', name: 'Immich', opens: 'maximized' }]),
  });
});

it('says what to do about an app that is not there', async () => {
  await expect(desk.use('change_windows', { window: 'plex', opens: 'tab' })).rejects.toThrow(
    /No installed app is called "plex".*Jellyfin.*install_app/,
  );
  await expect(desk.use('change_windows', { window: 'jellyfin' })).rejects.toThrow('Say what to change');
  await expect(desk.use('change_windows', { window: 'jellyfin', opens: 'tab', width: 900 })).rejects.toThrow('no size of its own');
  expect(desk.writes).toEqual([]);
});

it('puts the AI usage widget next to storage at small size', async () => {
  await expect(desk.use('change_home', { changes: [{ item: 'AI usage widget', size: 'small', after: 'storage' }] })).rejects.toThrow(
    /Disks is not a tile on Home.*Put it there first/,
  );
  await desk.use('change_home', { changes: [{ item: 'clock' }, { item: 'disks', size: 'large' }] });
  const plan = await desk.plan('change_home', { changes: [{ item: 'AI usage widget', size: 'small', after: 'storage' }] });
  expect(plan.effects[0]).toEqual({ label: 'AI usage on Home', value: 'Not on Home → Small' });
  expect(plan.look?.home?.after.tiles.at(-1)).toMatchObject({ widget: 'ai-usage', size: 'small', kind: 'widget' });
  await desk.use('change_home', { changes: [{ item: 'AI usage widget', size: 'small', after: 'storage' }] });
  expect(await home()).toEqual([
    'Applications large',
    'System status large',
    'Recent operations large',
    'Needs attention large',
    'Clock medium',
    'Disks large',
    'AI usage small',
  ]);
  await desk.use('change_home', { changes: [{ item: 'ai-usage', before: 'clock' }] });
  expect((await home()).slice(4)).toEqual(['AI usage small', 'Clock medium', 'Disks large']);
});

it('stands beside the other tile in every arranged view, and under it where there is no room', async () => {
  await desk.use('change_home', { changes: [{ item: 'disks', size: 'small' }] });
  const [disks] = (await desk.places.read(1)).places.home?.widgets ?? [];
  const saved = await desk.preferences.read(1);
  const id = `w:${disks?.key}`;
  const tiles = [
    { id: 'applications', x: 0 },
    { id, x: 0 },
  ];
  await desk.preferences.write(1, {
    ...saved,
    workspace: {
      ...saved.workspace,
      order: ['applications', 'activity', 'storage', 'attention'],
      hidden: ['activity', 'storage', 'attention'],
      wide: [],
      grid: {
        version: 1,
        wide: { columns: 4, tiles },
        phone: {
          columns: 2,
          tiles: [
            { id, x: 1 },
            { id: 'applications', x: 0 },
          ],
        },
      },
    },
  });
  await desk.use('change_home', { changes: [{ item: 'clock', size: 'medium', after: 'disks' }] });
  const grid = (await desk.preferences.read(1)).workspace?.grid;
  expect(grid?.wide?.tiles.map(({ x }) => x)).toEqual([0, 0, 1]);
  expect(grid?.phone?.tiles.map(({ x }) => x)).toEqual([1, 0, 0]);
  expect(await home()).toEqual(['Applications large', 'Disks small', 'Clock medium']);
});

it('puts an app on Home next to another one, and takes it off', async () => {
  await desk.use('change_home', { changes: [{ item: 'immich' }, { item: 'vaultwarden' }] });
  await desk.use('change_home', { changes: [{ item: 'jellyfin', after: 'immich' }] });
  expect((await desk.preferences.read(1)).workspace?.pinnedApps).toEqual(['immich:orbis', 'jellyfin:orbis', 'vault:orbis']);
  await desk.use('change_home', { changes: [{ do: 'remove', item: 'immich' }] });
  expect((await desk.use('get_home')).pinned_apps).toEqual([
    { app: 'jellyfin:orbis', name: 'Jellyfin' },
    { app: 'vault:orbis', name: 'Vaultwarden' },
  ]);
});

it('shows one disk, makes a card smaller, hides one and resets', async () => {
  await desk.use('change_home', {
    changes: [
      { item: 'disks', only: 'films' },
      { item: 'System status', size: 'medium' },
      { do: 'remove', item: 'recent-operations' },
    ],
  });
  const { on_home, hidden_cards } = await desk.use('get_home');
  expect(on_home).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'Disks', shows_only: 'Films' }),
      { name: 'System status', kind: 'card', size: 'medium' },
    ]),
  );
  expect(hidden_cards).toEqual(['Recent operations']);
  await expect(desk.use('change_home', { changes: [{ item: 'disks', only: 'Cellar' }] })).rejects.toThrow('System, Films, or all');
  await expect(desk.use('change_home', { changes: [{ item: 'needs-attention', size: 'small' }] })).rejects.toThrow('sizes large');
  await desk.use('change_home', { reset: true });
  expect((await home())[2]).toBe('Recent operations large');
  expect((await desk.preferences.read(1)).workspace?.grid?.only).toBeDefined();
});

it('keeps both halves of Home together when one cannot be saved', async () => {
  desk.world.refuse = '/desktop-preferences';
  await expect(desk.use('change_home', { changes: [{ item: 'clock' }, { item: 'jellyfin' }] })).rejects.toThrow('Refused');
  expect((await desk.places.read(1)).places.home?.widgets).toEqual([]);
});

it('tells the truth about the bars', async () => {
  await expect(desk.use('change_bars', { add: 'CPU' })).rejects.toThrow(/cannot show widgets.*change_home/);
  await expect(desk.use('change_bars', { remove: 'clock' })).rejects.toThrow(/There is no "clock" in the bars.*Light and dark, Tasks/);
  await expect(desk.use('change_bars', { remove: 'battery' })).rejects.toThrow('cannot be removed, only moved');
  const { now } = await desk.use('change_bars', { top: ['search', 'tasks'], bottom: 'corner', hides: 'automatic' });
  expect(now).toEqual([
    'Top bar, first to last: Search, Tasks, Light and dark, Battery, Server address, Sign out',
    'Bottom bar: Corner button',
    'Bottom bar while you work: Hides by itself',
  ]);
  desk.world.decides = ['bars'];
  await expect(desk.use('change_bars', { bottom: 'bar' })).rejects.toThrow('choose_look');
});

it('sets a wallpaper, and refuses one that the theme would hide', async () => {
  const plan = await desk.plan('set_wallpaper', { picture: 'ocean', dim: 20 });
  expect(plan.look?.wallpaper).toMatchObject({ before: { picture: 'match-colours', dim: 0 }, after: { picture: 'ocean', dim: 20 } });
  expect(await desk.use('set_wallpaper', { picture: 'ocean', dim: 20 })).toMatchObject({
    verified: true,
    now: ['Wallpaper: Ocean', 'Wallpaper dimming: 20%'],
  });
  await expect(desk.use('set_wallpaper', { picture: 'uploaded' })).rejects.toThrow('upload_wallpaper');
  await expect(desk.use('set_wallpaper', { picture: 'sunset' })).rejects.toThrow('must be one of frost');
  desk.world.picture = 'a'.repeat(64);
  await desk.use('set_wallpaper', { picture: 'uploaded' });
  expect((await desk.use('get_desktop', { show: ['wallpaper'] })).wallpaper).toMatchObject({ picture: 'uploaded', dim: 20 });
  desk.world.decides = ['wallpaper'];
  await expect(desk.use('set_wallpaper', { picture: 'frost' })).rejects.toThrow('brings its own background');
});

it('makes it like it was before, step by step, from the answers alone', async () => {
  const saved = async () => [await desk.preferences.read(1), (await desk.places.read(1)).places.home ?? { widgets: [] }];
  const before = await saved();
  const first = await desk.use('set_wallpaper', { picture: 'ocean' });
  const second = await desk.use('change_home', { changes: [{ item: 'clock' }, { item: 'disks', size: 'small' }, { item: 'jellyfin' }] });
  const third = await desk.use('change_home', {
    changes: [
      { do: 'remove', item: 'clock' },
      { item: 'disks', size: 'large' },
    ],
  });
  expect(await desk.undo(third)).toMatchObject({ verified: true, changed: true });
  expect(await home()).toEqual(expect.arrayContaining(['Clock medium', 'Disks small']));
  expect((await desk.undo(second)).now).toEqual(expect.arrayContaining(['Clock on Home: Not on Home', 'Apps on Home: None']));
  const last = await desk.undo(first);
  expect(last.now).toEqual(['Wallpaper: Matches the colours, Frost']);
  expect(await saved()).toEqual(before);
  await desk.undo(last);
  expect((await desk.use('get_desktop', { show: ['wallpaper'] })).wallpaper).toMatchObject({ picture: 'ocean' });
});

it('keeps a later widget between cards when undoing the first widget', async () => {
  const clock = await desk.use('change_home', { changes: [{ item: 'clock' }] });
  await desk.use('change_home', { changes: [{ item: 'disks', after: 'applications' }] });
  const before = (await home()).filter((item) => !item.startsWith('Clock'));
  expect(before[1]).toBe('Disks medium');
  await desk.undo(clock);
  expect(await home()).toEqual(before);
});

it('takes back only what it changed itself', async () => {
  const answer = await desk.use('change_home', { changes: [{ item: 'clock' }] });
  await desk.use('change_home', { changes: [{ item: 'disks' }] });
  const saved = await desk.preferences.read(1);
  await desk.preferences.write(1, fromPins(saved, ['vault:orbis']));
  await desk.undo(answer);
  expect((await home()).filter((name) => /Clock|Disks/.test(name))).toEqual(['Disks medium']);
  expect((await desk.use('get_home')).pinned_apps).toEqual([{ app: 'vault:orbis', name: 'Vaultwarden' }]);
});

it('undoes added and removed pins without discarding pins added later or bringing back pins removed later', async () => {
  await desk.use('change_home', { changes: [{ item: 'jellyfin' }, { item: 'immich' }] });
  const answer = await desk.use('change_home', { changes: [{ do: 'remove', item: 'jellyfin' }] });
  await desk.preferences.write(1, fromPins(await desk.preferences.read(1), ['vault:orbis']));
  await desk.undo(answer);
  expect((await desk.preferences.read(1)).workspace?.pinnedApps).toEqual(['jellyfin:orbis', 'vault:orbis']);
});
it('keeps a pin added after the assistant pinned the first app', async () => {
  const answer = await desk.use('change_home', { changes: [{ item: 'jellyfin' }] });
  await desk.preferences.write(1, fromPins(await desk.preferences.read(1), ['jellyfin:orbis', 'vault:orbis']));
  await desk.undo(answer);
  expect((await desk.preferences.read(1)).workspace?.pinnedApps).toEqual(['vault:orbis']);
});

it('checks the arguments of an undo and keeps them out of other changes', async () => {
  await expect(desk.use('save_desktop_preferences', { undo: true, home: { widgets: [] } })).rejects.toThrow('exactly as the result had them');
  await expect(desk.use('save_desktop_preferences', { clear: [['mode']] })).rejects.toThrow('belong to an undo');
  await expect(desk.use('save_desktop_preferences', { preferences: { density: 'compact' } })).rejects.toThrow('get_desktop_preferences');
});

it('offers an answer that fits, however much changed', async () => {
  desk.world.installed.push(
    ...Array.from({ length: 60 }, (_, index) => app(`a-rather-long-name-${index}:orbis`, `A rather long name ${index}`, 10 + index)),
  );
  const answer = await desk.use('change_home', { changes: desk.world.installed.slice(-40).map(({ info }) => ({ item: info.urn })) });
  expect(JSON.stringify(answer).length).toBeLessThan(4000);
  expect(await desk.undo(answer)).toMatchObject({ verified: true });
  expect((await desk.use('get_home')).pinned_apps).toEqual([]);
});
const fromPins = (saved: Awaited<ReturnType<typeof desk.preferences.read>>, pinnedApps: string[]) => ({
  ...saved,
  ...(saved.workspace && { workspace: { ...saved.workspace, pinnedApps } }),
});

it('moves, bins and restores the icons of a classic desktop', async () => {
  await expect(desk.use('change_desktop_icons', { changes: [{ do: 'remove', icon: 'jellyfin' }] })).rejects.toThrow(
    /no icons on the desktop.*choose_look/,
  );
  desk.world.bin = true;
  await desk.use('change_home', { changes: [{ item: 'jellyfin' }] });
  const icons = async () =>
    (await desk.use('get_desktop', { show: ['icons'] })).icons as { on_desktop: { name: string }[]; recycle_bin: { name: string }[] };
  expect((await icons()).on_desktop.map(({ name }) => name)).toEqual(['Jellyfin', 'Router']);
  await desk.use('change_desktop_icons', {
    changes: [
      { do: 'place', icon: 'immich', column: 2, row: 3 },
      { do: 'remove', icon: 'jellyfin' },
      { do: 'remove', icon: 'router' },
    ],
  });
  expect(await icons()).toEqual({
    on_desktop: [{ id: 'app:immich:orbis', name: 'Immich', column: 2, row: 3 }],
    recycle_bin: [
      { id: 'app:jellyfin:orbis', name: 'Jellyfin' },
      { id: 'link:7', name: 'Router' },
    ],
  });
  await expect(desk.use('change_desktop_icons', { changes: [{ do: 'place', icon: 'jellyfin', column: 2, row: 3 }] })).rejects.toThrow(
    'Immich stands there already',
  );
  expect(await desk.use('change_desktop_icons', { changes: [{ do: 'restore' }] })).toMatchObject({ verified: true });
  expect((await icons()).recycle_bin).toEqual([]);
  desk.world.installed.push(app('new:orbis', 'New', 9));
  expect((await icons()).on_desktop.map(({ name }) => name)).toContain('New');
});

it('adds, moves, resizes and removes the widgets on the desktop of a theme, and never touches Home', async () => {
  const add = { changes: [{ widget: 'storage', size: 'medium', only: 'films' }] };
  await expect(desk.use('change_desktop_widgets', add)).rejects.toThrow(/no widgets on a desktop.*change_home/);
  desk.world.widgets = true;
  const widgets = async () =>
    ((await desk.use('get_desktop', { show: ['widgets'] })).widgets as { on_desktop: { id: string; widget: string }[] }).on_desktop;
  expect(await widgets()).toEqual([
    { id: 'firstclock', widget: 'clock', name: 'Clock', size: 'small', place: 'in line at the right' },
    { id: 'firstload', widget: 'system-load', name: 'System load', size: 'small', place: 'in line at the right' },
  ]);
  const before = await home();
  expect((await desk.plan('change_desktop_widgets', add)).effects[0]).toEqual({
    label: 'Disks on the desktop',
    value: 'Not on the desktop → Medium, only Films, in line at the right',
  });
  const added = await desk.use('change_desktop_widgets', add);
  expect(added).toMatchObject({ verified: true, changed: true });
  const moved = await desk.use('change_desktop_widgets', {
    changes: [
      { do: 'change', widget: 'clock', side: 'left', x: 300, y: 40 },
      { do: 'change', widget: 'disks', size: 'large', only: 'all' },
      { do: 'remove', widget: 'cpu' },
    ],
  });
  expect(await widgets()).toEqual([
    { id: 'firstclock', widget: 'clock', name: 'Clock', size: 'small', side: 'left', x: 300, y: 40 },
    { id: expect.stringMatching(/^[a-z0-9]{16}$/), widget: 'disks', name: 'Disks', size: 'large', place: 'in line at the right' },
  ]);
  await desk.undo(moved);
  expect(await widgets()).toMatchObject([{ widget: 'clock' }, { widget: 'system-load' }, { widget: 'disks', size: 'medium', shows_only: 'Films' }]);
  await desk.undo(added);
  expect((await desk.preferences.read(1)).workspace?.desktopWidgets).toBeUndefined();
  expect(await home()).toEqual(before);
});

it('keeps an emptied desktop empty, and brings the first widgets back on reset', async () => {
  desk.world.widgets = true;
  const saved = async () => (await desk.preferences.read(1)).workspace?.desktopWidgets;
  const emptied = await desk.use('change_desktop_widgets', {
    changes: [
      { do: 'remove', widget: 'clock' },
      { do: 'remove', widget: 'system-load' },
    ],
  });
  expect(emptied).toMatchObject({ verified: true });
  expect(await saved()).toEqual([]);
  await desk.use('change_desktop_widgets', { reset: true });
  expect(await saved()).toBeUndefined();
  const again = await desk.use('change_desktop_widgets', { changes: [{ do: 'remove', widget: 'clock' }] });
  await desk.use('change_desktop_widgets', { changes: [{ widget: 'disks' }] });
  expect((await desk.undo(again)).note).toContain('Some values changed');
  expect((await saved())?.map(({ widget }) => widget)).toEqual(['system-load', 'disks']);
});

it('says plainly what is wrong with a change of the desktop widgets', async () => {
  desk.world.widgets = true;
  const change = (...changes: object[]) => desk.use('change_desktop_widgets', { changes });
  await expect(change({ widget: 'weather' })).rejects.toThrow('There is no widget called "weather". There are ai-usage, disks');
  await expect(change({ do: 'remove', widget: 'disks' })).rejects.toThrow('Disks is not on the desktop. There now: Clock, System load.');
  await expect(change({ widget: 'clock' }, { do: 'remove', widget: 'clock' })).rejects.toThrow(
    /Clock is on the desktop 2 times.*firstclock \(small\)/,
  );
  await expect(change({ do: 'change', widget: 'clock', x: 5 })).rejects.toThrow('Give x and y together');
  await expect(change({ do: 'change', widget: 'clock' })).rejects.toThrow('Say what changes about Clock');
  await expect(change({ widget: 'clock', only: 'Films' })).rejects.toThrow('cannot show just one thing');
  await expect(change(...Array.from({ length: 23 }, () => ({ widget: 'clock' })))).rejects.toThrow('The desktop holds 24 widgets');
  desk.answers['/widgets'] = {
    widgets: [{ id: 'note', active: { ok: true, manifest: { id: 'note', name: 'Note', sizes: ['bar', 'small'], data: [] } } }],
  };
  await expect(change({ widget: 'note', size: 'large' })).rejects.toThrow('Note has the sizes small, not large.');
  expect(desk.writes).toEqual([]);
});

it('leaves a later wallpaper and widget resize in place on undo', async () => {
  const first = await desk.use('set_wallpaper', { picture: 'ocean' });
  await desk.use('set_wallpaper', { picture: 'frost' });
  await desk.undo(first);
  expect((await desk.use('get_desktop', { show: ['wallpaper'] })).wallpaper).toMatchObject({ picture: 'frost' });
  const clock = await desk.use('change_home', { changes: [{ item: 'clock' }] });
  await desk.use('change_home', { changes: [{ item: 'clock', size: 'large' }] });
  await desk.undo(clock);
  expect(await home()).toContain('Clock large');
});
it('reports a partial Home save when compensation is lost', async () => {
  const put = desk.api.put;
  let done = false;
  desk.api.put = async (...args) => {
    if (done) throw new Error('Refused');
    done = true;
    return put(...args);
  };
  expect(await desk.use('change_home', { changes: [{ item: 'clock' }, { item: 'jellyfin' }] })).toMatchObject({ verified: false, partial: true });
});

it('requires an exact app id for changes when some installed apps are missing from the list', async () => {
  desk.answers['/apps/installed'] = { installed: desk.installed, omitted: 1 };
  desk.world.bin = true;
  const full = 'jellyfin:orbis';
  await expect(installedId(desk.api, 'Jellyfin')).rejects.toThrow(/full id/);
  expect(await installedId(desk.api, full)).toBe(full);
  for (const [tool, input] of [
    ['change_windows', { window: 'Jellyfin', opens: 'tab' }],
    ['change_home', { pin: 'Jellyfin' }],
    ['change_home', { changes: [{ item: 'Jellyfin' }] }],
    ['change_desktop_icons', { changes: [{ do: 'remove', icon: 'Jellyfin' }] }],
  ] as const)
    await expect(desk.plan(tool, input)).rejects.toThrow(/full id/);
  await desk.plan('change_home', { pin: full });
});
