import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ActionConfirmationChoices } from './ActionConfirmationChoices';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from './Dialog';
import { PressedDialogContent } from './PressedDialogContent';

beforeEach(() => {
  document.documentElement.dataset.orbisEffects = 'low';
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(300, 200, 140, 40));
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(230);
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([new DOMRect(300, 200, 140, 40)] as unknown as DOMRectList);
});
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.orbisEffects;
  vi.restoreAllMocks();
});

const yes = vi.fn();
function App({ text, inPlace = true }: { text?: string; inPlace?: boolean }) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setAsking(true)}>
        Stop
      </button>
      <Dialog open={asking} onOpenChange={setAsking}>
        <PressedDialogContent kind="question" inPlace={inPlace} {...(!text && { 'aria-describedby': undefined })}>
          <DialogHeader>
            <DialogTitle>Stop Jellyfin?</DialogTitle>
          </DialogHeader>
          {text ? <DialogDescription>{text}</DialogDescription> : null}
          <ActionConfirmationChoices
            confirmLabel="Stop it"
            cancelLabel="Cancel"
            onCancel={() => setAsking(false)}
            onConfirm={() => {
              yes();
              setAsking(false);
            }}
          />
        </PressedDialogContent>
      </Dialog>
    </>
  );
}
const question = () => document.querySelector<HTMLElement>('[role="dialog"]');
const ask = async (view: ReturnType<typeof render>) => {
  const button = view.getByText('Stop');
  fireEvent.pointerDown(button);
  await act(async () => fireEvent.click(button, { detail: 1 }));
  return button;
};

it('puts a short question on the line of its button and hides the button under it', async () => {
  const view = render(<App />);
  const button = await ask(view);
  expect(question()?.dataset.inPlace).toBe('line');
  expect(button.hasAttribute('data-asking')).toBe(true);
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Cancel' })));
  await waitFor(() => expect(question()).toBeNull());
  expect(button.hasAttribute('data-asking')).toBe(false);
});

it('opens a popup out of the button unless the button is told to ask itself', async () => {
  const view = render(<App inPlace={false} />);
  const button = await ask(view);
  expect(question()?.dataset).toMatchObject({ confirmationMorph: 'true' });
  expect(question()?.hasAttribute('data-in-place')).toBe(false);
  expect(button.hasAttribute('data-asking')).toBe(false);
});

it('opens to more than one line when there is more to say', async () => {
  const view = render(<App text={'Its data stays. '.repeat(8)} />);
  await ask(view);
  expect(question()?.dataset.inPlace).toBe('tall');
});

it('does not take the second half of a double click for an answer', async () => {
  yes.mockClear();
  const view = render(<App />);
  await ask(view);
  const answer = view.getByRole('button', { name: 'Stop it' });
  await act(async () => fireEvent.click(answer, { detail: 2 }));
  expect(yes).not.toHaveBeenCalled();
  const later = performance.now() + 1000;
  vi.spyOn(performance, 'now').mockReturnValue(later);
  await act(async () => fireEvent.click(answer, { detail: 1 }));
  expect(yes).toHaveBeenCalledOnce();
});

it('answers at once for somebody who uses the keyboard', async () => {
  yes.mockClear();
  const view = render(<App />);
  await ask(view);
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Stop it' }), { detail: 0 }));
  expect(yes).toHaveBeenCalledOnce();
});

it('gives the button back when the page goes away under the question', async () => {
  const view = render(<App />);
  const button = await ask(view);
  view.unmount();
  expect(button.hasAttribute('data-asking')).toBe(false);
});
