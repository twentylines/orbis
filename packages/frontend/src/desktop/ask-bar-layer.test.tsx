import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AskView } from '@/modules/ask/use-ask';
import { AskBarLayer } from './ask-bar-layer';

const ask = vi.hoisted(() => ({
  view: 'chat' as AskView,
  working: false,
  text: '',
  rows: [],
  selected: 0,
  ai: true,
  fresh: vi.fn(),
  closed: vi.fn(),
  write: vi.fn(),
}));
vi.mock('@/modules/ask/use-ask', () => ({ useAsk: () => ask }));
vi.mock('@/modules/ask/ask-chat', () => ({ AskChat: () => null }));
vi.mock('@/modules/ask/ask-list', () => ({ AskList: () => null }));
vi.mock('@/modules/ask/ask-context', () => ({ AskContext: () => null }));
vi.mock('@/modules/ask/ask-picker', () => ({ AskModelButton: () => null, AskModels: () => null }));
vi.mock('@/components/markdown/late-markdown', () => ({ usePreloadedMarkdown: () => undefined }));

const trigger = { current: null as HTMLButtonElement | null };
const show = () =>
  render(
    <div className="desktop-system-bar">
      <button type="button" ref={trigger}>
        Search
      </button>
      <AskBarLayer trigger={trigger} wish={{} as never} early={{ current: '' }} open onClose={() => undefined} onNews={() => undefined} />
    </div>,
  );

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ['during an answer', true],
  ['after an answer', false],
])('keeps the conversation when Backspace is pressed in the empty field %s', async (_when, working) => {
  Object.assign(ask, { view: 'chat', working });
  show();
  await userEvent.type(await screen.findByRole('combobox'), '{Backspace}{Backspace}');
  expect(ask.fresh).not.toHaveBeenCalled();
});

it('leaves the list of earlier conversations with Backspace', async () => {
  Object.assign(ask, { view: 'earlier', working: false });
  show();
  await userEvent.type(await screen.findByRole('combobox'), '{Backspace}');
  expect(ask.fresh).toHaveBeenCalledOnce();
});
