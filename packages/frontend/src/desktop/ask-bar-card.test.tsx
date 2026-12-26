import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AskRow } from '@/modules/ask/ask-row';
import type { Ask } from '@/modules/ask/use-ask';
import { AskBarLayer } from './ask-bar-layer';

const state = vi.hoisted(() => ({ ask: {} as Partial<Ask> }));
vi.mock('@/modules/ask/use-ask', () => ({ useAsk: () => state.ask }));
vi.mock('@/modules/ask/ask-chat', () => ({ AskChat: () => null }));
vi.mock('@/modules/ask/ask-watch', () => ({ useWatched: () => ({ watchers: [], asking: [] }) }));
vi.mock('@/modules/ask/ask-ring', () => ({ AskRing: () => null, createRing: () => null }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1 } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const row = (id: string, more: Partial<AskRow> = {}): AskRow => ({
  id,
  label: id,
  short: 'Running',
  icon: null,
  act: { kind: 'go', path: `/${id}` },
  ...more,
});
const opus = { program: { id: 'claude:1', name: 'Claude Code' }, model: { id: 'opus', name: 'Opus', efforts: [] }, effort: 'default' };
const calls = { run: vi.fn(), act: vi.fn(), move: vi.fn(), closed: vi.fn() };
const results = {
  ai: true,
  view: 'search',
  text: 'jelly',
  rows: [
    row('Jellyfin', { act: { kind: 'launch', request: {} as never }, actions: [row('restart', { label: 'Restart Jellyfin', short: 'Restart' })] }),
    row('far', { label: 'Jellyfin', place: 'Harbor' }),
    row('ask', { act: { kind: 'ask' } }),
  ],
  selected: 0,
  messages: [],
  queued: [],
  waiting: [],
  mode: 'ask',
  choice: opus,
  shown: opus,
  isLoaded: true,
  ...calls,
};
let frames: FrameRequestCallback[] = [];
let now = 0;
const field = new DOMRect(492, 36, 456, 40);
const frame = () => {
  now += 1000 / 60;
  const due = frames;
  frames = [];
  act(() => due.forEach((run) => void run(now)));
};
const box = () => document.querySelector<HTMLElement>('.ask-card');
const width = () => Number.parseFloat(box()?.style.width ?? '');
const layer = (open = true) => (
  <AskBarLayer
    {...{
      first: undefined,
      resumes: { all: [], checked: 0, first: undefined },
      open,
      onOpen: vi.fn(),
      onClose: vi.fn(),
      onNews: vi.fn(),
      wish: { count: 1, scope: 'all', text: '' },
      early: { current: '' },
    }}
    trigger={{ current: document.querySelector<HTMLButtonElement>('#trigger') }}
    card={{ seat: { current: document.querySelector<HTMLElement>('#seat') }, face: <span>Search or ask</span>, isResting: true }}
  />
);

beforeEach(() => {
  document.body.innerHTML = '<header class="desktop-system-bar"><button id="trigger"><span id="seat"></span></button></header>';
  now = performance.now();
  frames = [];
  vi.stubGlobal('innerWidth', 1440);
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(220);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.id === 'trigger' ? field : this.matches('.desktop-system-bar') ? new DOMRect(36, 24, 1368, 64) : new DOMRect();
  });
  state.ask = { ...results } as unknown as Partial<Ask>;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('takes the place of the field in the same frame, grows into the card and goes back into it', () => {
  const bar = document.querySelector('.desktop-system-bar');
  const { rerender } = render(layer());
  expect(bar).toHaveAttribute('data-ask');
  expect([box()?.style.left, box()?.style.top, box()?.style.width]).toEqual(['492px', '36px', '456px']);
  const widths = [width()];
  for (let count = 0; count < 70; count++) {
    frame();
    widths.push(width());
  }
  expect(width()).toBe(756);
  expect(Math.max(...widths)).toBeGreaterThan(756);
  rerender(layer(false));
  const card = box();
  for (let count = 0; count < 90 && box(); count++) {
    expect(bar).toHaveAttribute('data-ask');
    frame();
    if (box()) widths.push(width());
  }
  expect(box()).toBeNull();
  expect(card?.style.visibility).toBe('hidden');
  expect(bar).not.toHaveAttribute('data-ask');
  expect(widths.at(-1)).toBeLessThan(459);
  expect(Math.max(...widths.slice(1).map((value, index) => Math.abs(value - (widths[index] ?? value))))).toBeLessThan(60);
});

it('turns round where it is', () => {
  const { rerender } = render(layer());
  for (let count = 0; count < 8; count++) frame();
  const before = width();
  expect(before).toBeGreaterThan(500);
  rerender(layer(false));
  expect(width()).toBe(before);
  frame();
  expect(Math.abs(width() - before)).toBeLessThan(60);
});

it('stands there at once with reduced motion', () => {
  document.documentElement.dataset.orbisMotion = 'reduced';
  const { rerender } = render(layer());
  frame();
  expect(width()).toBe(756);
  rerender(layer(false));
  frame();
  expect(box()).toBeNull();
  delete document.documentElement.dataset.orbisMotion;
});

it('shows the best result with its actions, other servers by name and the question to Orbis below', () => {
  render(layer());
  for (let count = 0; count < 40; count++) frame();
  const options = screen.getAllByRole('option');
  expect(options.map((one) => one.getAttribute('aria-label'))).toEqual(['Open Jellyfin', 'Jellyfin, Harbor, Running', 'Ask Orbis about “jelly”']);
  expect(screen.getByText('On other servers')).toBeInTheDocument();
  expect(options[1]).toHaveTextContent('HarborRunning');
  fireEvent.click(screen.getByRole('button', { name: 'Restart Jellyfin' }));
  expect(calls.act).toHaveBeenCalledWith(expect.objectContaining({ id: 'restart' }));
  fireEvent.click(options[2] as Element);
  expect(calls.run).toHaveBeenCalledWith(2);
  expect(document.querySelector('[class*="dot"]')).toBeNull();
  const input = screen.getByRole('combobox');
  expect(document.getElementById(input.getAttribute('aria-activedescendant') ?? '')).toBe(options[0]);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(calls.move).toHaveBeenCalledWith(1);
});
