import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useAppWindowGeometry } from './app-window-geometry';
import type { AppWindowMode } from './app-window-layout';

const area = { x: 0, y: 0, width: 1600.4, height: 872.6 };
const start = { x: 200, y: 100, width: 800, height: 500 };
const held = new Set<number>();
beforeEach(() => {
  held.clear();
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => {
    run();
    return 0;
  });
  Object.assign(HTMLElement.prototype, {
    setPointerCapture: (id: number) => held.add(id),
    hasPointerCapture: (id: number) => held.has(id),
    releasePointerCapture: (id: number) => held.delete(id),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Window() {
  const [mode, place] = useState<AppWindowMode>('floating');
  const target = useRef<HTMLDivElement>(null);
  const geometry = useAppWindowGeometry({
    area,
    mode,
    ratio: 0.5,
    saved: start,
    moveTarget: target,
    save: () => undefined,
    place,
    onDetachChange: () => undefined,
  });
  return (
    <div ref={target}>
      <output>
        {JSON.stringify({ mode, bounds: geometry.bounds, gesture: geometry.gestureKind, preview: geometry.preview, loose: geometry.pulledLoose })}
      </output>
      <button type="button" onClick={() => place(mode === 'floating' ? 'maximized' : 'floating')}>
        Maximise
      </button>
      <button type="button" {...geometry.resize('e')} onKeyDown={geometry.keyboard}>
        Edge
      </button>
      <button type="button" onKeyDown={geometry.keyboard} onClick={() => geometry.beginKeyboard('move')}>
        Title
      </button>
    </div>
  );
}
const state = () => JSON.parse(screen.getByRole('status').textContent ?? '');
const resting = { mode: 'floating', bounds: start, gesture: null, preview: null, loose: false };

test('a maximised window is exactly the area, and restoring leaves nothing of a gesture behind', () => {
  render(<Window />);
  const button = screen.getByRole('button', { name: 'Maximise' });
  fireEvent.click(button);
  expect(state()).toEqual({ ...resting, mode: 'maximized', bounds: area });
  fireEvent.click(button);
  expect(state()).toEqual(resting);
  expect(held.size).toBe(0);
});

test('a resize cancelled with Escape lets go of the pointer, and with it of its cursor', () => {
  render(<Window />);
  const edge = screen.getByRole('button', { name: 'Edge' });
  fireEvent.pointerDown(edge, { pointerId: 7, button: 0, clientX: 1000, clientY: 300 });
  fireEvent.pointerMove(edge, { pointerId: 7, clientX: 1060, clientY: 300 });
  expect(state()).toMatchObject({ gesture: 'resize', bounds: { width: 860 } });
  expect(held).toEqual(new Set([7]));
  fireEvent.keyDown(edge, { key: 'Escape' });
  expect(held.size).toBe(0);
  expect(state()).toEqual(resting);
  act(() => void fireEvent.pointerMove(edge, { pointerId: 7, clientX: 1200, clientY: 300 }));
  expect(state()).toEqual(resting);
});

test('a finished resize keeps its size and lets go of the pointer', () => {
  render(<Window />);
  const edge = screen.getByRole('button', { name: 'Edge' });
  fireEvent.pointerDown(edge, { pointerId: 7, button: 0, clientX: 1000, clientY: 300 });
  fireEvent.pointerMove(edge, { pointerId: 7, clientX: 1060, clientY: 300 });
  fireEvent.pointerUp(edge, { pointerId: 7 });
  expect(state()).toEqual({ ...resting, bounds: { ...start, width: 860 } });
  expect(held.size).toBe(0);
});

test('a maximised window counts as loose from the first movement, until it is let go or put back', () => {
  render(<Window />);
  fireEvent.click(screen.getByRole('button', { name: 'Maximise' }));
  const title = screen.getByRole('button', { name: 'Title' });
  fireEvent.click(title);
  expect(state()).toMatchObject({ mode: 'maximized', gesture: 'move', loose: false });
  fireEvent.keyDown(title, { key: 'ArrowDown' });
  expect(state()).toMatchObject({ mode: 'maximized', loose: true });
  fireEvent.keyDown(title, { key: 'Escape' });
  expect(state()).toEqual({ ...resting, mode: 'maximized', bounds: area });
  fireEvent.click(title);
  fireEvent.keyDown(title, { key: 'ArrowDown' });
  fireEvent.keyDown(title, { key: 'Enter' });
  expect(state()).toMatchObject({ mode: 'floating', gesture: null, loose: false });
});
