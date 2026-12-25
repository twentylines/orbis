import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ReactElement, type ReactNode, useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { TranslatableError } from '@/types/error.types';
import { useChangedElsewhere, type Version } from './changed-elsewhere';
import { type Drafts, DraftsContext } from './page-frame';

/** Refuses what began with an older version, as the server does. */
const server = { value: 'one', revision: 1 };
const send = vi.fn(async (value: string, from?: string) => {
  if (from !== undefined && from !== String(server.revision)) throw new TranslatableError('Changed', {}, 412);
  server.value = value;
  server.revision++;
});
const read = vi.fn(async (): Promise<Version<string>> => ({ value: server.value, revision: String(server.revision) }));
const failed = vi.fn();
const theirs = (value: string) => {
  server.value = value;
  server.revision++;
};
beforeEach(() => {
  Object.assign(server, { value: 'one', revision: 1 });
  vi.clearAllMocks();
});

const drafts: Drafts = { set: () => undefined, mayDiscard: async () => true };
const inWindow = (children: ReactNode) => <DraftsContext.Provider value={drafts}>{children}</DraftsContext.Provider>;

function Editor({ loaded }: { loaded: Version<string> }) {
  const [text, setText] = useState(loaded.value);
  const { save, question } = useChangedElsewhere({
    edited: (since) => text !== since,
    loaded,
    same: (left, right) => left === right,
    read,
    take: setText,
    failed,
  });
  return (
    <>
      <textarea aria-label="Text" value={text} onChange={(event) => setText(event.target.value)} />
      <button
        type="button"
        onClick={() =>
          void save(
            () => text,
            (headers, value) => send(value, headers['if-match']),
          )
        }
      >
        Save
      </button>
      {question}
    </>
  );
}
const opened: Version<string> = { value: 'one', revision: '1' };
const type = (value: string) => fireEvent.change(screen.getByLabelText('Text'), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

/** A panel keeps the element it was opened with, so its values never change. */
function Panel({ children }: { children: ReactElement }) {
  const [kept] = useState(children);
  return kept;
}

it('asks before it replaces a change from another window, also in a panel that keeps its first values', async () => {
  render(
    inWindow(
      <Panel>
        <Editor loaded={opened} />
      </Panel>,
    ),
  );
  theirs('theirs');
  type('mine');
  press('Save');
  await screen.findByRole('button', { name: 'Save mine' });
  expect(server.value).toBe('theirs');
  press('Save mine');
  await waitFor(() => expect(server.value).toBe('mine'));
  expect(failed).not.toHaveBeenCalled();
});

it('can take the newer version instead, and then saves without a question', async () => {
  render(inWindow(<Editor loaded={opened} />));
  theirs('theirs');
  type('mine');
  press('Save');
  await screen.findByRole('button', { name: 'Save mine' });
  press('Use the newer version');
  await waitFor(() => expect(screen.getByLabelText('Text')).toHaveProperty('value', 'theirs'));
  type('theirs and mine');
  press('Save');
  await waitFor(() => expect(server.value).toBe('theirs and mine'));
});

it('saves twice in a row without asking about its own change', async () => {
  render(inWindow(<Editor loaded={opened} />));
  type('two');
  press('Save');
  await waitFor(() => expect(server.value).toBe('two'));
  type('three');
  press('Save');
  await waitFor(() => expect(server.value).toBe('three'));
  expect(screen.queryByRole('button', { name: 'Save mine' })).toBeNull();
});

it('saves nothing and says so when the newer version cannot be read', async () => {
  render(inWindow(<Editor loaded={opened} />));
  theirs('theirs');
  read.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  type('mine');
  press('Save');
  await waitFor(() => expect(failed).toHaveBeenCalledOnce());
  expect(String(failed.mock.calls[0]?.[0])).toContain('Nothing was saved');
  expect(server.value).toBe('theirs');
  expect(send).toHaveBeenCalledOnce();
});

it('asks again when a third version arrives while the question is open', async () => {
  render(inWindow(<Editor loaded={opened} />));
  theirs('theirs');
  type('mine');
  press('Save');
  await screen.findByRole('button', { name: 'Save mine' });
  theirs('a third');
  press('Save mine');
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await screen.findByRole('button', { name: 'Save mine' });
  expect(server.value).toBe('a third');
});

it('shows a newer version at once while nothing is typed', () => {
  const { rerender } = render(inWindow(<Editor loaded={opened} />));
  rerender(inWindow(<Editor loaded={{ value: 'two', revision: '2' }} />));
  expect(screen.getByLabelText('Text')).toHaveProperty('value', 'two');
});

it('changes nothing in the look of Orbis', async () => {
  const { rerender } = render(<Editor loaded={opened} />);
  theirs('theirs');
  type('mine');
  press('Save');
  await waitFor(() => expect(server.value).toBe('mine'));
  expect(send).toHaveBeenCalledWith('mine', undefined);
  expect(read).not.toHaveBeenCalled();
  rerender(<Editor loaded={{ value: 'two', revision: '9' }} />);
  expect(screen.getByLabelText('Text')).toHaveProperty('value', 'mine');
});

it.each(['Save mine', 'Use the newer version'])('takes what nobody can change here from the version it replaces: %s', async (choice) => {
  const saved: string[] = [];
  const stored = { value: { text: 'one', env: 'A=1' }, revision: '1' };
  const loaded = { ...stored };
  const put = async (headers: { 'if-match'?: string }, value: typeof stored.value) => {
    if (headers['if-match'] !== stored.revision) throw new TranslatableError('Changed', {}, 412);
    saved.push(value.env);
  };
  function Both() {
    const { save, question } = useChangedElsewhere({
      edited: () => true,
      loaded,
      same: (left, right) => left.text === right.text && left.env === right.env,
      read: async () => ({ ...stored }),
      take: () => undefined,
      failed,
    });
    return (
      <>
        <button type="button" onClick={() => void save(({ env }) => ({ text: 'mine', env }), put)}>
          Save
        </button>
        {question}
      </>
    );
  }
  render(inWindow(<Both />));
  Object.assign(stored, { value: { text: 'theirs', env: 'A=2' }, revision: '2' });
  press('Save');
  fireEvent.click(await screen.findByRole('button', { name: choice }));
  if (choice !== 'Save mine') press('Save');
  await waitFor(() => expect(saved).toEqual(['A=2']));
});
