import { builtInPalettes } from '@runtipi/common/schemas/colour-palette';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { act, useState } from 'react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { DesktopPreferences } from '@/desktop/preferences';
import { useColourPresets } from '@/desktop/use-colour-presets';
import { NewPreset, ColourPresetEditor, OwnPresetCards, PresetsFull } from './colour-presets';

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
      <PresetsFull />
      <ColourPresetEditor />
      <NewPreset />
    </>
  );
}
const hex = () => screen.getByLabelText(/hex value$/) as HTMLInputElement;
async function choose(label: string, preset: string) {
  fireEvent.pointerDown(screen.getByLabelText(`More for ${preset}`), { button: 0, ctrlKey: false, pointerType: 'mouse' });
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
  await choose('Delete', 'Graphite (edited)');
  fireEvent.click(await screen.findByLabelText('Delete'));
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
  fireEvent.click(screen.getByText('New preset'));
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Morning' } });
  await act(async () => fireEvent.click(screen.getByLabelText('Add')));
  expect(shown.colours.presets.map(({ name }) => name)).toEqual(['Evening', 'Morning']);
  await choose('Rename', 'Morning');
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Graphite' } });
  fireEvent.click(screen.getByLabelText('Rename'));
  expect(screen.getByRole('alert').textContent).toContain('already');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Night' } });
  await act(async () => fireEvent.click(screen.getByLabelText('Rename')));
  await choose('Delete', 'Night');
  await act(async () => fireEvent.click(await screen.findByLabelText('Delete')));
  expect(shown.colours.presets.map(({ name }) => name)).toEqual(['Evening']);
  expect(shown.colours.chosen).toBeNull();
  expect(shown.preset).toBe('graphite');
});

it('leaves the colours of a built-in preset alone when there is no room for a copy', () => {
  const { colours, ...rest } = state.value as DesktopPreferences;
  const full = Array.from({ length: 24 }, (_, index) => ({
    id: `p-${index}`,
    name: `P ${index}`,
    base: 'frost',
    wallpaper: 'frost',
    ...builtInPalettes('frost'),
  }));
  state.value = { ...rest, colours: { ...colours, presets: full } };
  render(<Page />);
  const editor = () => hex().closest('.colour-preset-editor') as HTMLElement;
  expect(editor().hasAttribute('inert')).toBe(true);
  expect(screen.getAllByText(/24 own presets/).map((line) => line.textContent)).toEqual([
    'You have 24 own presets. Delete one to change these colours or to add another.',
  ]);
  fireEvent.change(hex(), { target: { value: '#7c3aed' } });
  expect((state.value as DesktopPreferences).colours.presets).toEqual(full);
  fireEvent.click(screen.getByText('P 3'));
  expect(editor().hasAttribute('inert')).toBe(false);
  screen.getByText('You have 24 own presets. Delete one to add another.');
});

it('keeps the menu of a preset open under the questions of its entries', async () => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(300, 200, 140, 30));
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([new DOMRect(300, 200, 140, 30)] as unknown as DOMRectList);
  document.documentElement.dataset.orbisEffects = 'low';
  render(<Page />);
  fireEvent.change(hex(), { target: { value: '#7c3aed' } });
  await choose('Delete', 'Graphite (edited)');
  await screen.findByLabelText('Delete');
  expect(document.querySelector('[role="menu"][data-state="open"]')?.hasAttribute('inert')).toBe(true);
  delete document.documentElement.dataset.orbisEffects;
  vi.restoreAllMocks();
});
