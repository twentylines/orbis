import type { ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import { silentFrameworkSounds } from '@runtipi/common/schemas/theme-framework-registry';
import type { FrameworkProjection } from '@runtipi/common/schemas/theme-framework-resolution';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { FrameworkLayoutView } from './framework-layout-view';

const document: ThemeFrameworkDocument = {
  schema: 'orbis.theme-framework.v1',
  id: 'colour-editor',
  version: '1.0.0',
  name: 'Colour editor',
  settingsVersion: 1,
  requires: { api: 1, releases: ['1.0.0'] },
  supportsUiRevisions: [],
  assets: [],
  components: [],
  tokens: {
    colours: {
      background: '#ffffff',
      surface: '#ffffff',
      ink: '#111111',
      muted: '#444444',
      accent: '#2255bb',
      danger: '#a01010',
      focus: '#2255bb',
    },
    typography: { family: 'system', baseSize: 16, scale: 1 },
    spacing: { unit: 4, gap: 16, inset: 16 },
    shape: { radius: 16, borderWidth: 1 },
    motion: { duration: 180, curve: 'standard' },
  },
  modes: [],
  icons: [],
  tokenRules: [],
  tokenBindings: [],
  settings: [{ kind: 'colour', key: 'accent', label: 'Accent', group: 'colours', default: '#2255bb' }],
  conditions: [],
  customisation: { hostControls: 'always', sections: [], presets: [] },
  layouts: [
    {
      viewport: 'desktop',
      columns: 1,
      nodes: [
        {
          id: 'accent-field',
          kind: 'control',
          setting: 'accent',
          slot: 'shell.primary',
          parent: null,
          anchor: 'viewport.safe',
          order: 0,
          placement: { kind: 'flow', span: 1 },
        },
      ],
    },
  ],
  sounds: silentFrameworkSounds(),
};
const viewport = { x: 0, y: 0, width: 1200, height: 700 };
const projection: FrameworkProjection = {
  status: 'resolved',
  reason: null,
  profile: 'desktop',
  viewport,
  contentHeight: 60,
  overflow: 'auto',
  revealFocus: true,
  wrap: 'words',
  escapes: [],
  nodes: [
    {
      id: 'accent-field',
      parent: null,
      order: 0,
      space: 'flow-content',
      layer: 'theme',
      placement: 'flow',
      rect: { x: 0, y: 0, width: 200, height: 60 },
      contentHeight: 60,
      overflow: 'auto',
      revealFocus: true,
      wrap: 'words',
      reflowed: false,
    },
  ],
  regions: [{ parent: null, rect: viewport, contentHeight: 60, overflow: 'auto', revealFocus: true }],
};

test.each([
  { isComposing: true, keyCode: 13 },
  { isComposing: false, keyCode: 229 },
])('composing Enter keeps the field focused and lets the next Enter commit the draft (%j)', (composition) => {
  const save = vi.fn();
  render(
    <FrameworkLayoutView
      document={document}
      values={[]}
      projection={projection}
      tokens={{ ...document.tokens, backgroundInk: document.tokens.colours.ink }}
      bindings={{
        renderCore: () => null,
        scopes: {},
        onAction: vi.fn(),
        onSetting: save,
        onAssetError: vi.fn(),
        icons: {},
      }}
      textScale={1}
    />,
  );
  const field = screen.getByRole('textbox', { name: 'Accent' });
  field.focus();
  fireEvent.change(field, { target: { value: '#123456' } });
  fireEvent.keyDown(field, { key: 'Enter', ...composition });
  expect(field).toHaveFocus();
  expect(save).not.toHaveBeenCalled();

  fireEvent.keyDown(field, { key: 'Enter', isComposing: false, keyCode: 13 });
  expect(field).not.toHaveFocus();
  expect(save).toHaveBeenCalledExactlyOnceWith('accent', '#123456');
});
