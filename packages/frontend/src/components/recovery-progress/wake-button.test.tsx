import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setLook, type ThemeOfLook } from '@/modules/themes/active-look';
import { WakeButton } from './wake-button';

const calls = vi.hoisted(() => ({ made: vi.fn(), moved: vi.fn(), rested: vi.fn(), drawn: vi.fn(), stopped: vi.fn(), broken: false }));
vi.mock('./wake-space', () => ({
  WakeSpace: class {
    constructor() {
      calls.made();
      if (calls.broken) throw new Error('No WebGL');
    }
    place() {}
    move(_seconds: number, state: string, step: number) {
      calls.moved(state, step);
      return state !== 'asleep';
    }
    rest(awake: boolean, step: number) {
      calls.rested(awake, step);
    }
    draw() {
      calls.drawn();
    }
    stop() {
      calls.stopped();
    }
  },
}));

const pixel = { fillRect: () => undefined, getImageData: () => ({ data: [200, 220, 215, 255] }) };
let frames: FrameRequestCallback[] = [];
const frame = () =>
  act(() => {
    const now = frames;
    frames = [];
    for (const run of now) run(performance.now());
  });

beforeEach(() => {
  frames = [];
  calls.broken = false;
  for (const spy of [calls.made, calls.moved, calls.rested, calls.drawn, calls.stopped]) spy.mockClear();
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(pixel as unknown as RenderingContext);
});
afterEach(() => {
  setLook(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-orbis-motion');
});

const scene = () => document.querySelector('.wake-space');

test('a press asks to wake in the same event, once, and before anything moves', () => {
  const wake = vi.fn();
  const view = render(<WakeButton space state="asleep" onWake={wake} />);
  frame();
  const button = view.getByRole('button', { name: 'Wake Orbis' });
  fireEvent.click(button);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(calls.moved).not.toHaveBeenCalledWith('waking', expect.anything());
  view.rerender(<WakeButton space state="waking" onWake={wake} />);
  fireEvent.click(button);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(button.getAttribute('aria-label')).toBe('Waking Orbis');
  expect(button.getAttribute('aria-busy')).toBe('true');
  expect(document.activeElement).toBe(button);
});

test('the scene follows how far waking is, and stands still again once a failed wake is back', () => {
  const view = render(<WakeButton space state="asleep" onWake={vi.fn()} />);
  frame();
  expect(scene()?.hasAttribute('data-ready')).toBe(true);
  frame();
  expect(frames).toHaveLength(0);
  view.rerender(<WakeButton space state="waking" step={1} onWake={vi.fn()} />);
  frame();
  expect(calls.moved).toHaveBeenLastCalledWith('waking', 1);
  view.rerender(<WakeButton space state="waking" step={2} onWake={vi.fn()} />);
  frame();
  expect(calls.moved).toHaveBeenLastCalledWith('waking', 2);
  view.rerender(<WakeButton space state="asleep" onWake={vi.fn()} />);
  frame();
  expect(calls.moved).toHaveBeenLastCalledWith('asleep', 0);
  expect(frames).toHaveLength(0);
  expect(view.getByRole('button', { name: 'Wake Orbis' }).hasAttribute('aria-busy')).toBe(false);
  view.unmount();
  expect(calls.stopped).toHaveBeenCalled();
});

test('with reduced motion it is one still picture', () => {
  document.documentElement.dataset.orbisMotion = 'reduced';
  const view = render(<WakeButton space state="asleep" onWake={vi.fn()} />);
  frame();
  view.rerender(<WakeButton space state="waking" step={1} onWake={vi.fn()} />);
  expect(calls.rested).toHaveBeenLastCalledWith(true, 1);
  expect(calls.moved).not.toHaveBeenCalled();
  expect(frames).toHaveLength(0);
});

test.each([
  ['WebGL', () => Object.assign(calls, { broken: true })],
  ['any canvas', () => vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)],
])('without %s the simple version stands and still wakes', (_, take) => {
  take();
  const wake = vi.fn();
  const view = render(<WakeButton space state="asleep" onWake={wake} />);
  frame();
  expect(scene()?.hasAttribute('data-ready')).toBe(false);
  const button = view.getByRole('button', { name: 'Wake Orbis' });
  expect(button.hasAttribute('data-space')).toBe(false);
  fireEvent.click(button);
  expect(wake).toHaveBeenCalledTimes(1);
});

test('no scene stands in a theme, nor where nobody asked for one', () => {
  setLook({ id: 'hills', windows: false, categories: 'cards', theme: { screens: {} } as unknown as ThemeOfLook });
  const view = render(<WakeButton space state="waking" onWake={vi.fn()} />);
  frame();
  expect(scene()).toBeNull();
  view.unmount();
  setLook(null);
  render(<WakeButton state="waking" onWake={vi.fn()} />);
  frame();
  expect(scene()).toBeNull();
  expect(calls.made).not.toHaveBeenCalled();
});
