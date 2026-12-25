import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { useChangedElsewhere } from './changed-elsewhere';
import { PageFrameContext, type PageFrame } from './page-frame';

const frame: PageFrame = { wide: true, categories: 'cards', setUnsaved: () => undefined, inUse: () => true };

function Editor({ loaded, server, save }: { loaded: string; server: () => Promise<string>; save: (text: string) => void }) {
  const [text, setText] = useState(loaded);
  const { guard, saved, question } = useChangedElsewhere({ edited: (from) => text !== from, loaded, read: server, take: setText });
  return (
    <>
      <textarea aria-label="Text" value={text} onChange={(event) => setText(event.target.value)} />
      <button
        type="button"
        onClick={() =>
          void guard(() => {
            save(text);
            saved(text);
          })
        }
      >
        Save
      </button>
      {question}
    </>
  );
}
const type = (value: string) => fireEvent.change(screen.getByLabelText('Text'), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('asks before it replaces a change from another window', async () => {
  const save = vi.fn();
  render(
    <PageFrameContext.Provider value={frame}>
      <Editor loaded="one" server={async () => 'theirs'} save={save} />
    </PageFrameContext.Provider>,
  );
  type('mine');
  press('Save');
  await screen.findByRole('button', { name: 'Save mine' });
  expect(save).not.toHaveBeenCalled();
  press('Save mine');
  expect(save).toHaveBeenCalledWith('mine');
});

it('can take the newer version instead, and then saves without a question', async () => {
  const save = vi.fn();
  render(
    <PageFrameContext.Provider value={frame}>
      <Editor loaded="one" server={async () => 'theirs'} save={save} />
    </PageFrameContext.Provider>,
  );
  type('mine');
  press('Save');
  await screen.findByRole('button', { name: 'Save mine' });
  press('Use the newer version');
  await waitFor(() => expect(screen.getByLabelText('Text')).toHaveProperty('value', 'theirs'));
  type('theirs and mine');
  press('Save');
  await waitFor(() => expect(save).toHaveBeenCalledWith('theirs and mine'));
});

it('shows a newer version at once while nothing is typed', () => {
  const view = (loaded: string) => (
    <PageFrameContext.Provider value={frame}>
      <Editor loaded={loaded} server={async () => loaded} save={() => undefined} />
    </PageFrameContext.Provider>
  );
  const { rerender } = render(view('one'));
  rerender(view('two'));
  expect(screen.getByLabelText('Text')).toHaveProperty('value', 'two');
});

it('changes nothing in the look of Orbis', () => {
  const save = vi.fn();
  const server = vi.fn(async () => 'theirs');
  const { rerender } = render(<Editor loaded="one" server={server} save={save} />);
  type('mine');
  press('Save');
  expect(save).toHaveBeenCalledWith('mine');
  expect(server).not.toHaveBeenCalled();
  rerender(<Editor loaded="two" server={server} save={save} />);
  expect(screen.getByLabelText('Text')).toHaveProperty('value', 'mine');
});
