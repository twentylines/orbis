import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../DropdownMenu/DropdownMenu';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../ContextMenu/ContextMenu';
import { Dialog, DialogDescription, DialogTitle } from './Dialog';
import { PressedDialogContent } from './PressedDialogContent';
import { QuestionFormContext } from './question-form';

beforeEach(() => {
  document.documentElement.dataset.orbisEffects = 'low';
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(300, 200, 140, 30));
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([new DOMRect(300, 200, 140, 30)] as unknown as DOMRectList);
});
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.orbisEffects;
  vi.restoreAllMocks();
});

function Server() {
  const [asking, setAsking] = useState(false);
  const [gone, setGone] = useState(false);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger>More</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Open</DropdownMenuItem>
          {gone ? null : (
            <DropdownMenuItem asks onSelect={() => setAsking(true)}>
              Restart
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={asking} onOpenChange={setAsking}>
        <PressedDialogContent kind="question">
          <DialogTitle>Restart Attic?</DialogTitle>
          <DialogDescription>Its apps stop.</DialogDescription>
          <button type="button" data-cancel onClick={() => setAsking(false)}>
            Cancel
          </button>
          <button
            type="button"
            onClick={() => {
              setGone(true);
              setAsking(false);
            }}
          >
            Yes
          </button>
        </PressedDialogContent>
      </Dialog>
    </>
  );
}

const ask = async (view: ReturnType<typeof render>) => {
  fireEvent.keyDown(view.getByText('More'), { key: 'Enter' });
  await act(async () => fireEvent.click(await view.findByText('Restart')));
  await view.findByText('Yes');
};
const menu = () => document.querySelector<HTMLElement>('[role="menu"][data-state="open"]');

it('keeps the menu under the question of its entry until that is answered', async () => {
  const view = render(<Server />);
  await ask(view);
  expect(menu()?.hasAttribute('inert')).toBe(true);
  await act(async () => fireEvent.click(view.getByText('Cancel')));
  await waitFor(() => expect(view.queryByText('Yes')).toBeNull());
  expect(menu()?.hasAttribute('inert')).toBe(false);
});

it('closes the menu once the question is confirmed, even when the entry is gone by then', async () => {
  const view = render(<Server />);
  await ask(view);
  await act(async () => fireEvent.click(view.getByText('Yes')));
  await waitFor(() => expect(menu()).toBeNull());
});

it('closes the menu at once in a theme that asks in its own way', async () => {
  const view = render(
    <QuestionFormContext.Provider value={{ shape: 'dialog' }}>
      <Server />
    </QuestionFormContext.Provider>,
  );
  await ask(view);
  await waitFor(() => expect(menu()).toBeNull());
});

it('keeps a context menu under the question of its entry too, and closes it with a yes', async () => {
  function Link() {
    const [asking, setAsking] = useState(false);
    return (
      <>
        <ContextMenu>
          <ContextMenuTrigger>Router</ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem asks onSelect={() => setAsking(true)}>
              Delete
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
        <Dialog open={asking} onOpenChange={setAsking}>
          <PressedDialogContent kind="question">
            <DialogTitle>Delete Router?</DialogTitle>
            <button type="button" data-cancel onClick={() => setAsking(false)}>
              Cancel
            </button>
            <button type="button" onClick={() => setAsking(false)}>
              Yes
            </button>
          </PressedDialogContent>
        </Dialog>
      </>
    );
  }
  const view = render(<Link />);
  const press = async () => {
    const entry = await view.findByText('Delete');
    fireEvent.pointerDown(entry);
    await act(async () => fireEvent.click(entry));
    await view.findByText('Yes');
  };
  fireEvent.contextMenu(view.getByText('Router'));
  await press();
  expect(menu()?.hasAttribute('inert')).toBe(true);
  await act(async () => fireEvent.click(view.getByText('Cancel'), { detail: 0 }));
  await waitFor(() => expect(view.queryByText('Yes')).toBeNull());
  expect(menu()?.hasAttribute('inert')).toBe(false);
  await press();
  await act(async () => fireEvent.click(view.getByText('Yes'), { detail: 0 }));
  await waitFor(() => expect(menu()).toBeNull());
});
