import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { layoutMarks } from '../widgets/template-view';
import { HomeShot } from './home-shot';
import { type HomeJob, HomeShots } from './home-shots';
import { wholeNear, type Stop } from './lane-model';

vi.mock('@/desktop/preferences', () => ({ useDesktopDisplay: () => ({ resolvedMode: 'dark' }) }));

const job = (id: string, key: string, layout = 'a') => ({ id, key, layout }) as HomeJob;
const desktop = (clock: string, apps: string[]) => {
  const element = document.createElement('div');
  element.className = 'desktop';
  element.innerHTML = `<div class="workspace-greeting"><time></time><h1></h1></div><div class="workspace-widget-placed">${clock}</div>${apps
    .map((urn) => `<div class="workspace-app-entry" data-app="${urn}"></div>`)
    .join('')}`;
  return element;
};
const stop = (id: string, hour: number) => ({ kind: 'moment', moment: { id, at: new Date(2026, 11, 20, hour).getTime() } }) as Stop;
const shared = { phone: false, line: false, scope: null, serverName: 'Atlas', appName: (urn: string) => urn, appIcon: (urn: string) => urn };

beforeEach(() => {
  document.body.innerHTML = '<div id="root"><div class="desktop"><div class="desktop-wallpaper-layer"></div><p>today</p></div></div>';
});
afterEach(() => vi.restoreAllMocks());

describe('the Home of a moment', () => {
  test('shows only the wallpaper until it is drawn, then the arrangement of then', () => {
    const shots = new HomeShots();
    const { container } = render(<HomeShot {...shared} apps={[]} stop={stop('one', 9)} shots={shots} />);
    expect(container.querySelector('[data-waiting] .desktop-wallpaper-layer')).toBeTruthy();
    expect(container.textContent).toBe('');
    act(() => shots.keep(job('one', 'k1'), desktop('9:00', ['a:store'])));
    expect(container.querySelector('[data-waiting]')).toBeNull();
    expect(container.querySelector('h1')?.textContent).toBe('Good morning');
    expect(container.querySelector('.workspace-widget-placed')?.textContent).toBe('9:00');
  });

  test('keeps the Home before it, at its own time, for a moment that is not drawn yet', () => {
    const shots = new HomeShots();
    shots.keep(job('one', 'k1'), desktop('9:00', ['a:store']));
    const { container, rerender } = render(<HomeShot {...shared} apps={[]} stop={stop('one', 9)} shots={shots} />);
    rerender(<HomeShot {...shared} apps={[]} stop={stop('two', 20)} shots={shots} />);
    expect(container.querySelector('[data-waiting]')).toBeNull();
    expect(container.querySelector('.workspace-app-entry')).toBeTruthy();
    expect(container.querySelector('h1')?.textContent).toBe('Good evening');
  });

  test('changes only what differs when the card goes on to a moment with the same arrangement', () => {
    const shots = new HomeShots();
    shots.keep(job('one', 'k1'), desktop('9:00', ['a:store', 'b:store']));
    shots.keep(job('two', 'k2'), desktop('15:00', ['a:store', 'b:store']));
    const { container, rerender } = render(<HomeShot {...shared} apps={[]} stop={stop('one', 9)} shots={shots} />);
    const entry = container.querySelector('.workspace-app-entry');
    rerender(<HomeShot {...shared} apps={[{ urn: 'a:store', state: 'incomplete' }]} stop={stop('two', 15)} shots={shots} />);
    expect(container.querySelector('.workspace-app-entry')).toBe(entry);
    expect(entry?.getAttribute('data-ml-state')).toBe('incomplete');
    expect(container.querySelector('.workspace-widget-placed')?.textContent).toBe('15:00');
    rerender(<HomeShot {...shared} apps={[]} scope="b:store" stop={stop('two', 15)} shots={shots} />);
    expect([...container.querySelectorAll('.workspace-app-entry')].map((node) => node.getAttribute('data-ml-state'))).toEqual(['faded', 'saved']);
  });
});

test('a moment borrows a Home with the same arrangement until its own is drawn', () => {
  const shots = new HomeShots();
  expect(shots.lend('two', 'a')).toBe(false);
  shots.keep(job('one', 'k1'), desktop('9:00', []));
  expect(shots.lend('two', 'a')).toBe(true);
  expect(shots.find('two')).toBe(shots.find('one'));
  expect(shots.exact('two')).toBeUndefined();
  shots.keep(job('two', 'k2'), desktop('15:00', []));
  expect(shots.find('two')).not.toBe(shots.find('one'));
});

test('a moment that saved one app stands on the last whole one before it', () => {
  const moment = (id: string, at: number, whole: boolean) => ({ id, at, whole, why: 'hand' as const, addedBytes: null, apps: [] });
  const [old, middle, one, late] = [moment('old', 1, true), moment('middle', 2, true), moment('one', 3, false), moment('late', 4, true)];
  expect(wholeNear(one, [late, one, middle, old])?.id).toBe('middle');
  expect(wholeNear(one, [late, one])?.id).toBe('late');
  expect(wholeNear(one, [one])).toBeUndefined();
});

test('the marks of a widget say what its styles need to know about its inside', () => {
  const part = (name: string, kind?: string, children: unknown[] = []) => ({
    type: 'part',
    key: name,
    name,
    classes: [],
    children,
    ...(kind && { block: { kind } }),
  });
  const marks = (nodes: unknown[], name?: string) =>
    Object.entries(layoutMarks(nodes as never, name)).flatMap(([key, value]) => (value ? [key] : []));
  expect(marks([part('group'), part('group')])).toEqual(['data-paired']);
  expect(marks([part('group'), part('gauge', 'fill')])).toEqual(['data-filled']);
  expect(marks([part('column', undefined, [part('chart', 'line')])], 'columns')).toEqual(['data-edges']);
  expect(marks([part('column', undefined, [part('chart', 'bars')])], 'columns')).toEqual([]);
  expect(marks([part('group'), part('group')], 'group')).toEqual([]);
});
