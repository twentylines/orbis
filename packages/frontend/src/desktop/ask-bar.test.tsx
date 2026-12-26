import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { AskBar } from './ask-bar';

const resumes = vi.hoisted(() => ({ current: { all: [] as string[], checked: 0, first: undefined as string | undefined } }));
vi.mock('./ask-bar-layer', () => new Promise(() => undefined));
vi.mock('@/lib/idle-preload', () => ({ useIdlePreload: () => undefined }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: true }, assistantReady: true }) }));
vi.mock('@/modules/ask/use-resumes', () => ({ useResumes: () => resumes.current }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

it('leaves the keyboard alone while a conversation is taken up, and takes it once somebody opens the field', async () => {
  const page = () => (
    <>
      <input aria-label="Elsewhere" />
      <AskBar />
    </>
  );
  const { rerender } = render(page());
  const elsewhere = screen.getByLabelText('Elsewhere');
  elsewhere.focus();
  resumes.current = { all: ['c1'], checked: 1, first: 'c1' };
  rerender(page());
  await new Promise((done) => setTimeout(done, 50));
  expect(elsewhere).toHaveFocus();
  await userEvent.click(screen.getByRole('button', { name: 'Search Orbis' }));
  expect(screen.getByRole('textbox', { name: 'Search Orbis' })).toHaveFocus();
});
