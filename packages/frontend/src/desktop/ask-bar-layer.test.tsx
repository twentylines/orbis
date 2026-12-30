import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Ask } from '@/modules/ask/use-ask';
import { AskBarLayer } from './ask-bar-layer';
import { type Bar, BarContext } from './bar-context';

const state = vi.hoisted(() => ({ reduced: true, ask: {} as Partial<Ask>, tall: 0, resized: (): void => undefined }));
vi.mock('@/modules/ask/use-ask', () => ({ useAsk: () => state.ask }));
vi.mock('@/modules/ask/ask-chat', () => ({ AskChat: () => null }));
vi.mock('@/modules/ask/ask-watch', () => ({ useWatched: () => ({ watchers: [], asking: [] }) }));
vi.mock('@/modules/ask/ask-ring', () => ({ AskRing: ({ state }: { state?: string }) => <i data-ring={state ?? 'none'} /> }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1 } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./motion-setting', () => ({ prefersReducedMotion: () => state.reduced }));

const opus = { program: { id: 'claude:1', name: 'Claude Code' }, model: { id: 'opus', name: 'Opus', efforts: [] }, effort: 'default' };
const idle = {
  ai: true,
  view: 'chat',
  text: '',
  rows: [],
  messages: [],
  files: [],
  queued: [],
  waiting: [],
  mode: 'ask',
  choice: opus,
  shown: opus,
  isLoaded: true,
  ring: { state: undefined, pulse: undefined },
  closed: vi.fn(),
};
const frames: FrameRequestCallback[] = [];
const settle = () =>
  act(() => {
    while (frames.length) frames.shift()?.(performance.now());
  });
const layer = (first?: string, open = true) => (
  <div className="desktop-system-bar">
    <AskBarLayer
      {...{
        first,
        resumes: { all: [], checked: 0, first: undefined },
        open,
        onOpen: vi.fn(),
        onClose: vi.fn(),
        onNews: vi.fn(),
        wish: { count: 1, scope: 'all', text: '' },
        early: { current: '' },
      }}
      trigger={{ current: document.querySelector<HTMLButtonElement>('#trigger') }}
    />
  </div>
);
const height = () => Number.parseFloat(document.querySelector<HTMLElement>('.ask-panel')?.style.height ?? '');

beforeEach(() => {
  document.body.innerHTML = '<div class="desktop-system-bar"><button id="trigger"></button></div>';
  sessionStorage.clear();
  frames.length = 0;
  state.reduced = true;
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(run: () => void) {
        state.resized = run;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => state.tall);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const say = (tall: number) => {
  state.tall = tall;
  act(() => state.resized());
  settle();
};

it('only grows while a conversation is open, and starts small again with the next one', () => {
  state.ask = { ...idle } as unknown as Partial<Ask>;
  state.tall = 300;
  const { rerender } = render(layer());
  settle();
  expect(height()).toBe(300);
  say(140);
  expect(height()).toBe(300);
  say(420);
  expect(height()).toBe(420);
  say(5000);
  expect(height()).toBe(window.innerHeight - 16);
  state.ask = { ...idle, view: 'search' } as unknown as Partial<Ask>;
  state.tall = 160;
  rerender(layer());
  settle();
  expect(height()).toBe(160);
});

it('keeps the model in its place while an answer is written and while nothing can be chosen', () => {
  state.ask = { ...idle, working: true, lit: true } as unknown as Partial<Ask>;
  const { rerender } = render(layer());
  expect(screen.getByRole('button', { name: 'Model: Opus' })).toBeEnabled();
  state.ask = { ...idle, choice: undefined } as unknown as Partial<Ask>;
  rerender(layer());
  expect(screen.getByRole('button', { name: 'Model: Opus' })).toBeDisabled();
  state.ask = { ...idle, choice: undefined, shown: undefined } as unknown as Partial<Ask>;
  rerender(layer());
  expect(screen.getByRole('button', { name: 'Model' })).toBeDisabled();
});

it('stands there at full height after a reload, and is remembered only while it is open', () => {
  state.ask = { ...idle, current: 'c1' } as unknown as Partial<Ask>;
  state.tall = 300;
  const { unmount } = render(layer('c1'));
  expect(document.querySelector<HTMLElement>('.ask-bar')?.style.getPropertyValue('--ask-left')).toBe('1.0000');
  expect(height()).toBe(300);
  expect(sessionStorage.getItem('orbis-ask-open:1')).toBe('c1');
  unmount();
  expect(sessionStorage.getItem('orbis-ask-open:1')).toBeNull();
});

it('animates a manual opening after closing a conversation before it finished loading on reload', () => {
  state.ask = { ...idle, current: 'c1', loading: true } as unknown as Partial<Ask>;
  state.tall = 300;
  const { rerender } = render(layer('c1'));
  settle();
  rerender(layer('c1', false));
  settle();
  state.ask = { ...idle, current: 'c1' } as unknown as Partial<Ask>;
  rerender(layer('c1'));
  expect(document.querySelector<HTMLElement>('.ask-bar')?.style.getPropertyValue('--ask-left')).toBe('0.0000');
  expect(height()).toBe(0);
  settle();
  expect(height()).toBe(300);
});

it.each([
  ['chat', true, 0],
  ['chat', false, 0],
  ['earlier', false, 1],
] as const)('leaves only the list of earlier conversations with Backspace: %s, working %s', async (view, working, left) => {
  const fresh = vi.fn();
  state.ask = { ...idle, view, working, fresh } as unknown as Partial<Ask>;
  render(layer());
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Backspace' });
  expect(fresh).toHaveBeenCalledTimes(left);
});

/** A panel of 300 px over a conversation, with the places a real browser would give. */
const scrolls = (html = '') => {
  state.ask = { ...idle } as unknown as Partial<Ask>;
  state.tall = 300;
  render(layer());
  settle();
  const room = document.querySelector<HTMLElement>('.ask-scroll') as HTMLElement;
  document.querySelector('.ask-content')?.insertAdjacentHTML('beforeend', html);
  const view = window.innerHeight - 16;
  let top = 0;
  const written: number[] = [];
  const end = () => Math.max(0, state.tall - view);
  Object.defineProperties(room, {
    clientHeight: { get: () => view },
    scrollHeight: { get: () => state.tall },
    scrollTop: {
      get: () => Math.min(top, end()),
      set: (next: number) => {
        top = Math.min(Math.max(0, next), end());
        written.push(top);
      },
    },
  });
  const wheel = (by: number) => {
    fireEvent.wheel(room, { deltaY: by });
    top = Math.min(Math.max(0, room.scrollTop + by), end());
    fireEvent.scroll(room);
  };
  return { room, wheel, written, end };
};

it('is out of sight in the same frame that brings the small field back', () => {
  state.ask = { ...idle } as unknown as Partial<Ask>;
  state.tall = 300;
  const { rerender } = render(layer());
  settle();
  const bar = document.querySelector<HTMLElement>('.ask-bar');
  rerender(layer(undefined, false));
  settle();
  expect(bar?.isConnected).toBe(false);
  expect(bar?.style.visibility).toBe('hidden');
});

it('never moves the conversation while somebody scrolls, and follows its end again afterwards', () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const { room, wheel, written, end } = scrolls();
  say(4000);
  expect(room.scrollTop).toBe(end());
  written.length = 0;
  for (let step = 1; step <= 3; step++) {
    wheel(-1);
    say(4000 + step * 24);
  }
  vi.advanceTimersByTime(1000);
  say(4200);
  expect(written).toEqual([]);
  wheel(400);
  expect(room.scrollTop).toBe(end());
  vi.advanceTimersByTime(20);
  state.tall = 4260;
  act(() => state.resized());
  act(() => frames.shift()?.(performance.now()));
  expect(written).toEqual([]);
  vi.advanceTimersByTime(200);
  settle();
  expect(room.scrollTop).toBe(end());
  vi.useRealTimers();
});

it.each([
  ['an approval', '<section class="ask-permission" data-asks="true"><div class="ask-answers"><button>Allow</button></div></section>'],
  ['a question', '<section class="ask-asks"><form class="ask-request"><button>Skip</button></form></section>'],
])('keeps %s that waits for an answer where it can be pressed while more is written below', (_kind, html) => {
  const { room } = scrolls(html);
  const card = document.querySelector('.ask-permission, .ask-asks') as HTMLElement;
  Object.defineProperties(card, { offsetTop: { value: 1500 }, offsetHeight: { value: 200 } });
  say(1720);
  const { scrollTop } = room;
  expect(scrollTop).toBeGreaterThan(0);
  say(3000);
  expect(room.scrollTop).toBe(scrollTop);
  card.remove();
  say(3010);
  expect(room.scrollTop).toBe(3010 - (window.innerHeight - 16));
});

it('opens and closes immediately with reduced motion', () => {
  state.ask = { ...idle } as unknown as Partial<Ask>;
  state.tall = 220;
  const { rerender } = render(layer(undefined, true));
  const bar = document.querySelector('#trigger')?.parentElement;
  expect(bar).toHaveAttribute('data-ask');
  settle();
  expect(height()).toBe(220);
  rerender(layer(undefined, false));
  settle();
  expect(document.querySelector('.ask-bar')).toBeNull();
  expect(bar).not.toHaveAttribute('data-ask');
});

it('reverses in place while it is opening', () => {
  state.ask = { ...idle } as unknown as Partial<Ask>;
  state.tall = 220;
  state.reduced = false;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  let now = performance.now();
  const frame = () => {
    now += 1000 / 60;
    act(() => frames.splice(0).forEach((run) => void run(now)));
  };
  const { rerender } = render(layer(undefined, true));
  expect(height()).toBe(0);
  for (let i = 0; i < 6; i++) frame();
  const before = height();
  expect(before).toBeGreaterThan(0);
  expect(before).toBeLessThan(220);
  rerender(layer(undefined, false));
  expect(height()).toBe(before);
  frame();
  expect(Math.abs(height() - before)).toBeLessThan(60);
  for (let i = 0; i < 90 && frames.length; i++) frame();
  expect(document.querySelector('.ask-bar')).toBeNull();
});

it('points to the selected result and lets the keyboard and pointer choose', () => {
  const run = vi.fn();
  const move = vi.fn();
  const rows = [
    { id: 'jelly', label: 'Jellyfin', icon: null, act: { kind: 'go', path: '/jellyfin' } },
    { id: 'ask', label: 'Ask Orbis about “jelly”', icon: null, act: { kind: 'ask' } },
  ];
  state.ask = { ...idle, view: 'search', text: 'jelly', rows, selected: 0, run, move } as unknown as Partial<Ask>;
  render(layer(undefined, true));
  settle();
  const input = screen.getByRole('combobox');
  expect(document.getElementById(input.getAttribute('aria-activedescendant') ?? '')).toBe(screen.getByRole('option', { name: 'Jellyfin' }));
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(move).toHaveBeenCalledWith(1);
  fireEvent.click(screen.getByRole('option', { name: 'Ask Orbis about “jelly”' }));
  expect(run).toHaveBeenCalledWith(1);
});

it('lights the closed field while the assistant works and while a question waits', () => {
  const small = () => document.querySelector('#small [data-ring]')?.getAttribute('data-ring');
  document.body.innerHTML = '<div class="desktop-system-bar"><span id="small"><button id="trigger"></button></span></div>';
  const bar = { motion: { current: null }, setSearching: vi.fn() } as unknown as Bar;
  const shown = (open: boolean) => <BarContext.Provider value={bar}>{layer(undefined, open)}</BarContext.Provider>;
  state.ask = { ...idle, ring: { state: 'works', pulse: undefined } } as unknown as Partial<Ask>;
  const { rerender } = render(shown(false));
  rerender(shown(false));
  expect(small()).toBe('works');
  state.ask = { ...idle, ring: { state: 'waits', pulse: undefined } } as unknown as Partial<Ask>;
  rerender(shown(false));
  expect(small()).toBe('waits');
  rerender(shown(true));
  expect(small()).toBe('none');
});
