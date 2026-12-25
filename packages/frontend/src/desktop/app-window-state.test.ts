import { expect, test } from 'bun:test';
import { appWindowReducer as reduce, appWorkspace, minimizedAppGroups, type AppWindowState } from './app-window-state';

const first = { urn: 'first:store', name: 'First', launchUrl: 'https://first.local' };
const second = { urn: 'second:store', name: 'Second', launchUrl: 'https://second.local' };
const open = (state: AppWindowState, request = first) => reduce(state, { type: 'open', request });

test('activating a background floating window changes only stacking focus and preserves document identity/order', () => {
  const opened = open(open({ windows: [], section: '/dashboard' }), second);
  const background = opened.windows[0];
  const foreground = opened.windows[1];
  const focused = reduce(opened, { type: 'focus', urn: first.urn });
  expect(appWorkspace(focused).active).toBe(first.urn);
  expect(focused.windows).toBe(opened.windows);
  expect(focused.windows[0]).toBe(background);
  expect(focused.windows[1]).toBe(foreground);
  expect(focused.windows[0]?.request).toBe(first);
  expect(reduce(focused, { type: 'focus', urn: first.urn })).toBe(focused);
});

test('body activation keeps split geometry, ratio and both existing iframe request objects', () => {
  const paired = reduce(reduce(open({ windows: [] }), { type: 'place', urn: first.urn, mode: 'left' }), { type: 'pair', request: second });
  const resized = reduce(paired, { type: 'ratio', value: 0.63 });
  const before = appWorkspace(resized);
  const activated = reduce(resized, { type: 'focus', urn: first.urn });
  expect(activated.windows).toBe(resized.windows);
  expect(appWorkspace(activated).split).toBe(before.split);
  expect(appWorkspace(activated).ratio).toBe(0.63);
  expect(activated.windows.map((item) => item.request)).toEqual([first, second]);
});

test('switching to another managed address changes only the selected window document', () => {
  const paired = reduce(reduce(open({ windows: [] }), { type: 'place', urn: first.urn, mode: 'left' }), { type: 'pair', request: second });
  const next = reduce(paired, { type: 'address', urn: first.urn, previous: first.launchUrl, url: 'https://alternate.local/' });
  expect(appWorkspace(next)).toBe(appWorkspace(paired));
  expect(next.windows.find(({ request }) => request.urn === first.urn)?.request).toMatchObject({
    launchUrl: 'https://alternate.local/',
    preferredUrl: 'https://alternate.local/',
    tabUrl: first.launchUrl,
  });
  expect(next.windows.find(({ request }) => request.urn === second.urn)).toBe(paired.windows.find(({ request }) => request.urn === second.urn));
  expect(reduce(next, { type: 'address', urn: first.urn, previous: first.launchUrl, url: 'https://stale.local/' })).toBe(next);
});

test('snap offers a partner, pairs independent documents, and focusing either pane keeps both visible', () => {
  const snapped = reduce(open({ windows: [] }), { type: 'place', urn: first.urn, mode: 'left' });
  expect(appWorkspace(snapped).split).toEqual({ anchor: first.urn, side: 'left' });
  const paired = reduce(snapped, { type: 'pair', request: second });
  expect(paired.windows.map(({ mode, status }) => [mode, status])).toEqual([
    ['left', 'visible'],
    ['right', 'visible'],
  ]);
  const focused = reduce(paired, { type: 'focus', urn: first.urn });
  expect(focused.windows).toBe(paired.windows);
  expect(appWorkspace(focused).split?.partner).toBe(second.urn);
});

test('opening, minimizing, restoring and crossing the desktop breakpoint retain the same document requests', () => {
  const both = open(open({ windows: [] }), second);
  expect(both.windows.map(({ status }) => status)).toEqual(['visible', 'visible']);
  const restored = open(both);
  expect(restored.windows[0]?.request).toBe(first);
  expect(restored.windows[1]?.request).toBe(second);
  const compact = reduce(restored, { type: 'hide' });
  expect(compact.windows.every(({ status }) => status === 'minimized')).toBe(true);
  expect(open(compact).windows[0]?.request).toBe(first);
});

test('removing a split partner offers the empty half without replacing the surviving app', () => {
  const pair = reduce(reduce(open({ windows: [] }), { type: 'place', urn: first.urn, mode: 'right' }), { type: 'pair', request: second });
  const removed = reduce(pair, { type: 'remove', urn: second.urn });
  expect(appWorkspace(removed).split).toEqual({ anchor: first.urn, side: 'right' });
  expect(removed.windows).toHaveLength(1);
  expect(removed.windows[0]?.request).toBe(first);
  expect(removed.windows[0]?.status).toBe('visible');
});

test('closing either half reopens the picker after the close animation, retaining its ratio', () => {
  for (const closing of [first, second]) {
    let state = reduce(reduce(open({ windows: [] }), { type: 'place', urn: first.urn, mode: 'left' }), { type: 'pair', request: second });
    state = reduce(state, { type: 'ratio', value: 0.6 });
    const other = closing === first ? second : first;
    const pending = reduce(state, { type: 'close', urn: closing.urn });
    expect(appWorkspace(pending).split?.partner).toBe(second.urn);
    const complete = reduce(pending, { type: 'closed', urn: closing.urn });
    expect(appWorkspace(complete).split).toEqual({ anchor: other.urn, side: closing === first ? 'right' : 'left' });
    expect(appWorkspace(complete).ratio).toBe(0.6);
    expect(complete.windows[0]?.request).toBe(other);
  }
});

test('explicitly dismissing the picker survives closing a partner; snapping again reopens it', () => {
  const snapped = reduce(open({ windows: [] }), { type: 'place', urn: first.urn, mode: 'right' });
  let state = reduce(snapped, { type: 'dismiss-picker' });
  expect(appWorkspace(state).split).toEqual({ anchor: first.urn, side: 'right' });
  expect(appWorkspace(state).pickerDismissed).toBe(true);
  state = open(state, second);
  state = reduce(state, { type: 'remove', urn: second.urn });
  expect(appWorkspace(state).pickerDismissed).toBe(true);
  state = reduce(state, { type: 'place', urn: first.urn, mode: 'left' });
  expect(appWorkspace(state).pickerDismissed).toBe(false);
});

test('reusing an already opened app as a split partner preserves its document and stable DOM order', () => {
  const opened = open(open({ windows: [] }), second);
  const paired = reduce(reduce(opened, { type: 'place', urn: second.urn, mode: 'left' }), { type: 'pair', request: { ...first, name: 'New label' } });
  expect(paired.windows.map(({ request }) => request)).toEqual([first, second]);
  expect(paired.windows[0]?.request).toBe(first);
  expect(paired.windows[0]?.mode).toBe('right');
});

test('opening another app cannot cancel a pending close, and leaving desktop discards that closing frame', () => {
  const closing = reduce(open({ windows: [] }), { type: 'close', urn: first.urn });
  const opened = open(closing, second);
  expect(opened.windows[0]?.status).toBe('closing');
  expect(reduce(opened, { type: 'hide' }).windows.map(({ request }) => request.urn)).toEqual([second.urn]);
  expect(reduce(opened, { type: 'remove', urn: first.urn }).windows[0]?.status).toBe('visible');
});

test('section changes animate every visible window and restore only automatically minimized documents', () => {
  let state = open(open({ windows: [], section: '/dashboard' }), second);
  const third = { ...first, urn: 'third:store' };
  state = open(state, third);
  state = reduce(state, { type: 'minimize', urn: third.urn });
  state = reduce(state, { type: 'minimized', urn: third.urn });
  state = reduce(state, { type: 'visit', section: '/app-store' });
  expect(state.windows.map(({ status }) => status)).toEqual(['minimizing', 'minimizing', 'minimized']);
  state = reduce(state, { type: 'visit', section: '/dashboard' });
  expect(state.windows.map(({ status }) => status)).toEqual(['visible', 'visible', 'minimized']);
  expect(state.windows[0]?.request).toBe(first);
  state = reduce(state, { type: 'minimized', urn: first.urn });
  expect(state.windows[0]?.status).toBe('visible');
});

test('independent section groups preserve their split pair and active window', () => {
  let state = reduce(reduce(open({ windows: [], section: '/dashboard' }), { type: 'place', urn: first.urn, mode: 'left' }), {
    type: 'pair',
    request: second,
  });
  state = reduce(state, { type: 'ratio', value: 0.6 });
  state = reduce(state, { type: 'visit', section: '/apps' });
  const third = { ...first, urn: 'third:store' };
  state = open(state, third);
  expect(appWorkspace(state).active).toBe(third.urn);
  state = reduce(state, { type: 'visit', section: '/dashboard' });
  expect(appWorkspace(state).split).toEqual({ anchor: first.urn, side: 'left', partner: second.urn });
  expect(state.windows.map(({ status }) => status)).toEqual(['visible', 'visible', 'minimizing']);
  expect(state.windows.map(({ mode }) => mode)).toEqual(['left', 'right', 'floating']);
  expect(appWorkspace(state).ratio).toBe(0.6);
});

test('an obsolete close completion cannot remove a reopened window', () => {
  const closing = reduce(open({ windows: [] }), { type: 'close', urn: first.urn });
  const reopened = open(closing);
  expect(reduce(reopened, { type: 'closed', urn: first.urn })).toBe(reopened);
});

test('disabling windows keeps automatically minimized apps hidden when their section returns', () => {
  const leaving = reduce(open({ windows: [], section: '/dashboard' }), { type: 'visit', section: '/apps' });
  const disabled = reduce(leaving, { type: 'hide' });
  const returned = reduce(disabled, { type: 'visit', section: '/dashboard' });
  expect(returned.windows[0]?.status).toBe('minimized');
  expect(returned.windows[0]?.automatic).toBe(false);
});
test('minimizing either snapped pane minimizes and restores both windows as a pair', () => {
  let state = open(open({ windows: [], section: '/dashboard' }), second);
  state = reduce(state, { type: 'place', urn: first.urn, mode: 'right', partner: second.urn });
  expect(appWorkspace(state).split).toEqual({ anchor: first.urn, side: 'right', partner: second.urn });
  expect(state.windows.map(({ mode }) => mode)).toEqual(['right', 'left']);
  state = reduce(state, { type: 'minimize', urn: first.urn });
  state = reduce(state, { type: 'minimized', urn: first.urn });
  expect(minimizedAppGroups(state).map((members) => members.map(({ request }) => request))).toEqual([[first, second]]);
  state = open(state, second);
  expect(state.windows.map(({ status }) => status)).toEqual(['visible', 'visible']);
  expect(appWorkspace(state).split).toEqual({ anchor: first.urn, side: 'right', partner: second.urn });
});

test('ending a desktop session clears open and minimized windows and section workspaces', () => {
  const active = reduce(open(open({ windows: [], section: '/settings' }), second), { type: 'hide' });
  expect(active.windows).toHaveLength(2);
  expect(active.windows.every((window) => window.status === 'minimized')).toBe(true);
  expect(reduce(active, { type: 'reset-session' })).toEqual({ windows: [], section: '/dashboard' });
});

test('restoring a Home pair from Apps transfers both documents and the original split layout', () => {
  let state = reduce(reduce(open({ windows: [], section: '/dashboard' }), { type: 'place', urn: first.urn, mode: 'left' }), {
    type: 'pair',
    request: second,
  });
  state = reduce(state, { type: 'ratio', value: 0.62 });
  state = reduce(state, { type: 'visit', section: '/apps' });
  expect(minimizedAppGroups(state)).toHaveLength(1);
  state = open(state, second);
  expect(state.windows.map(({ section, status }) => [section, status])).toEqual([
    ['/apps', 'visible'],
    ['/apps', 'visible'],
  ]);
  expect(state.windows[0]?.request).toBe(first);
  expect(state.windows[1]?.request).toBe(second);
  expect(appWorkspace(state)).toMatchObject({ active: second.urn, ratio: 0.62, split: { anchor: first.urn, partner: second.urn, side: 'left' } });
  state = reduce(state, { type: 'visit', section: '/dashboard' });
  expect(appWorkspace(state).split).toBeUndefined();
  expect(minimizedAppGroups(state)).toHaveLength(1);
  state = reduce(state, { type: 'visit', section: '/apps' });
  expect(state.windows.map(({ status }) => status)).toEqual(['visible', 'visible']);
  expect(appWorkspace(state).ratio).toBe(0.62);
  expect(minimizedAppGroups(state)).toHaveLength(0);
});

test('moving an unrelated window leaves the split intact; unsnapping a pane creates independent tray items', () => {
  const third = { ...first, urn: 'third:store' };
  let state = reduce(reduce(open({ windows: [], section: '/apps' }), { type: 'place', urn: first.urn, mode: 'left' }), {
    type: 'pair',
    request: second,
  });
  state = open(state, third);
  state = reduce(state, { type: 'place', urn: third.urn, mode: 'floating' });
  expect(appWorkspace(state).split?.partner).toBe(second.urn);
  state = reduce(state, { type: 'place', urn: first.urn, mode: 'floating' });
  expect(appWorkspace(state).split).toBeUndefined();
  expect(state.windows.map(({ mode }) => mode)).toEqual(['floating', 'floating', 'floating']);
  state = reduce(state, { type: 'visit', section: '/dashboard' });
  expect(minimizedAppGroups(state).map((group) => group.length)).toEqual([1, 1, 1]);
});

test('restoring a pair into an occupied split preserves the other pair as a separate package', () => {
  const third = { ...first, urn: 'third:store' };
  const fourth = { ...second, urn: 'fourth:store' };
  let state = reduce(reduce(open({ windows: [], section: '/dashboard' }), { type: 'place', urn: first.urn, mode: 'left' }), {
    type: 'pair',
    request: second,
  });
  state = reduce(state, { type: 'visit', section: '/apps' });
  state = reduce(reduce(open(state, third), { type: 'place', urn: third.urn, mode: 'right' }), { type: 'pair', request: fourth });
  state = reduce(state, { type: 'ratio', value: 0.66 });
  state = open(state);
  expect(minimizedAppGroups(state).map((members) => members.map(({ request }) => request))).toEqual([[third, fourth]]);
  state = open(state, fourth);
  expect(minimizedAppGroups(state).map((members) => members.map(({ request }) => request))).toEqual([[first, second]]);
  expect(appWorkspace(state)).toMatchObject({ ratio: 0.66, split: { anchor: third.urn, partner: fourth.urn, side: 'right' } });
  state = reduce(state, { type: 'remove-group', urns: [first.urn, second.urn] });
  expect(state.windows.map(({ request }) => request)).toEqual([third, fourth]);
  expect(minimizedAppGroups(state)).toHaveLength(0);
});
