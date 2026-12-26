import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { dropWindow, raiseWindow, startWindowStack, useStackedWindow, useTopWindow, useWindowDepth } from './window-stack';

let stop: () => void;
beforeEach(() => {
  stop = startWindowStack();
});
afterEach(() => {
  cleanup();
  act(stop);
});

function App({ name, active, visible }: { name: string; active: boolean; visible: boolean }) {
  const stacked = useStackedWindow(`app:${name}`, active, visible);
  return (
    <button type="button" data-active={stacked.active} style={{ zIndex: stacked.zIndex }} onClick={stacked.raise(() => undefined)}>
      {name}
    </button>
  );
}
function Page({ name }: { name: string }) {
  const id = `page:${name}`;
  const depth = useWindowDepth(id);
  return (
    <button type="button" data-active={useTopWindow() === id} style={{ zIndex: 45 + Math.max(0, depth ?? 0) }} onClick={() => raiseWindow(id)}>
      {name}
    </button>
  );
}
const desk = (films = true) => (
  <>
    <App name="films" active visible={films} />
    <App name="photos" active={false} visible />
    <Page name="settings" />
  </>
);
const front = () =>
  screen
    .getAllByRole('button')
    .sort((left, right) => Number(right.style.zIndex) - Number(left.style.zIndex))
    .map(({ textContent, dataset }) => `${textContent}${dataset.active === 'true' ? ' in use' : ''}`)[0];

test('apps and system pages share one order, and only the uppermost window is in use', () => {
  const { rerender } = render(desk());
  expect(front()).toBe('films in use');
  act(() => raiseWindow('page:settings'));
  expect(front()).toBe('settings in use');
  for (const name of ['photos', 'settings', 'films', 'settings']) {
    act(() => screen.getByRole('button', { name }).click());
    expect(front()).toBe(`${name} in use`);
    expect(screen.getAllByRole('button').filter(({ dataset }) => dataset.active === 'true')).toHaveLength(1);
  }
  act(() => dropWindow('page:settings'));
  expect(front()).toBe('films in use');
  act(() => raiseWindow('page:settings'));
  rerender(desk(false));
  expect(front()).toBe('settings in use');
  rerender(desk());
  expect(front()).toBe('films in use');
});
