import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { act, useState } from 'react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { DesktopPreferences } from '@/desktop/preferences';
import { useColourPresets } from '@/desktop/use-colour-presets';
import { ColourPresetActions, ColourPresetEditor, OwnPresetCards } from './colour-presets';

let shown: DesktopPreferences;
const state = vi.hoisted(() => ({ value: null as unknown, set: (_: unknown) => undefined as undefined }));
vi.mock('@/desktop/preferences', async (load) => {
  const module = await load<typeof import('@/desktop/preferences')>();
  return {
    ...module,
    useDesktopPreferences: () => ({
      preferences: state.value,
      resolvedMode: 'light',
      update: (change: object) => state.set({ ...(state.value as object), ...change }),
    }),
  };
});

beforeAll(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
beforeEach(async () => {
  const { defaultDesktopPreferences } = await import('@/desktop/preferences');
  state.value = { ...defaultDesktopPreferences, preset: 'graphite' };
});
afterEach(cleanup);

function Page() {
  const [, again] = useState(0);
  state.set = (value) => {
    state.value = value;
    shown = value as DesktopPreferences;
    again((count) => count + 1);
  };
  const presets = useColourPresets();
  return (
    <>
      <button type="button" onClick={() => presets.choose('graphite')}>
        Graphite
      </button>
      <OwnPresetCards presets={presets} />
      <ColourPresetEditor />
      <ColourPresetActions />
    </>
  );
}
const hex = () => screen.getByLabelText(/hex value$/) as HTMLInputElement;
async function choose(label: string) {
  fireEvent.pointerDown(screen.getByLabelText(/^More for/), { button: 0, ctrlKey: false, pointerType: 'mouse' });
  fireEvent.click(await screen.findByText(label));
}

it('changes a built-in preset in a copy, live, and gives the original back', async () => {
  render(<Page />);
  fireEvent.change(hex(), { target: { value: '#7c3aed' } });
  expect(shown.colours.presets).toHaveLength(1);
  const [made] = shown.colours.presets;
  expect(made).toMatchObject({ name: 'Graphite (edited)', base: 'graphite' });
  expect(made?.light.surface).not.toBe('#fafafa');
  expect(made?.dark.surface).not.toBe('#141518');
  fireEvent.change(hex(), { target: { value: '#2255cc' } });
  expect(shown.colours.presets).toHaveLength(1);
  await choose('Reset colours');
  fireEvent.click(await screen.findByLabelText('Reset'));
  expect(shown.colours).toEqual({ chosen: null, presets: [] });
  expect(shown.preset).toBe('graphite');
});

it('changes one colour of one mode and warns about text that cannot be read', () => {
  render(<Page />);
  fireEvent.click(screen.getByText('Text'));
  fireEvent.change(hex(), { target: { value: '#fdfdfd' } });
  expect(shown.colours.presets[0]?.light.text).toBe('#fdfdfd');
  expect(shown.colours.presets[0]?.dark.text).toBe('#f1f1f3');
  expect(screen.getByText(/hard to read/).textContent).toContain('for text.');
});

it('adds, renames and deletes own presets', async () => {
  render(<Page />);
  fireEvent.click(screen.getByText('New preset'));
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Evening' } });
  await act(async () => fireEvent.click(screen.getByLabelText('Add')));
  expect(shown.colours.presets.map(({ name }) => name)).toEqual(['Evening']);
  await choose('Duplicate');
  expect(shown.colours.presets.map(({ name }) => name)).toEqual(['Evening', 'Evening 2']);
  await choose('Rename');
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Graphite' } });
  fireEvent.click(screen.getByLabelText('Rename'));
  expect(screen.getByRole('alert').textContent).toContain('already');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Night' } });
  await act(async () => fireEvent.click(screen.getByLabelText('Rename')));
  await choose('Delete');
  await act(async () => fireEvent.click(await screen.findByLabelText('Delete')));
  expect(shown.colours.presets.map(({ name }) => name)).toEqual(['Evening']);
  expect(shown.colours.chosen).toBeNull();
  expect(shown.preset).toBe('graphite');
});
