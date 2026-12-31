import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Button } from '@/components/ui/Button';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { QuestionFormContext, type QuestionForm, type QuestionShape } from '@/components/ui/Dialog/question-form';
import { Switch } from '@/components/ui/Switch/Switch';
import { WindowTitleContext } from '../workspace/window-title';
import { FallbackSurface } from '@/components/error/error-page';
import { setLook, type ThemeOfLook } from '../active-look';
import { createMessage, createQuestionForm } from './question';

const world = vi.hoisted(() => ({ broken: false }));
vi.mock('../templates/page-arrangement', () => ({ useFormat: () => String }));
vi.mock('../templates/theme-scope', () => ({
  useThemeScope: (_: unknown, { values }: { values: Record<string, string> }) => {
    if (world.broken) throw new Error('A value nobody expected');
    return {
      types: { values: {}, lists: {} },
      values: Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)),
      lists: {},
    };
  },
}));

const template = `<div class="ask"><h2 class="heading">{question.title}</h2><if data="question.text"><p class="words">{question.text}</p></if>
<if data="question.danger"><p class="risk">Careful</p></if><if data="question.from"><p class="from">{question.from}</p></if><slot name="answers"/></div>`;
const form = (shape: QuestionShape, source?: string): QuestionForm => {
  const { nodes, messages } = source ? checkTemplate(source, 'question') : { nodes: undefined, messages: [] };
  expect(messages).toEqual([]);
  return createQuestionForm({ shape, nodes, asset: () => undefined });
};
const own = (name: string) => document.querySelector(`[data-own="${name}"]`);
const question = () => document.querySelector<HTMLElement>('[part="question"]') as HTMLElement;
const yes = vi.fn();

function Uninstall({ text = 'Its data goes too.', more = true }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [backups, setBackups] = useState(false);
  return (
    <>
      <button ref={anchor} type="button" onClick={() => setOpen(true)}>
        Uninstall
      </button>
      <Dialog modal={false} open={open} onOpenChange={setOpen}>
        <AnchoredDialogContent action type="danger" anchor={anchor}>
          <DialogHeader>
            <DialogTitle>Uninstall Paper?</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            <p>{text}</p>
            {more ? <Switch label="Remove backups" checked={backups} onCheckedChange={setBackups} /> : null}
          </DialogDescription>
          <ActionConfirmationChoices cancelLabel="Cancel" confirmLabel="Uninstall it" onCancel={() => setOpen(false)} onConfirm={yes} />
        </AnchoredDialogContent>
      </Dialog>
      <a href="/elsewhere">Elsewhere</a>
    </>
  );
}
const ask = (shape: QuestionForm | null, element = <Uninstall />) => {
  const view = render(<QuestionFormContext.Provider value={shape}>{element}</QuestionFormContext.Provider>);
  fireEvent.click(screen.getByRole('button', { name: 'Uninstall' }));
  return view;
};
beforeEach(() => {
  document.documentElement.dataset.orbisEffects = 'low';
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  world.broken = false;
  yes.mockReset();
  vi.restoreAllMocks();
});

test('without a theme a question keeps its button, its shape and its pictures', () => {
  ask(null);
  expect(question().dataset).toMatchObject({ presentation: 'anchored', actionPill: 'true', confirmationMorph: 'true' });
  expect(question().hasAttribute('data-question-form')).toBe(false);
  expect(screen.getByRole('button', { name: 'Uninstall it' }).querySelector('svg')).toBeTruthy();
  expect(document.querySelector('[part="dialog.backdrop"]')).toBeNull();
});

test('question.html writes the heading and the explanation, and the answers keep their state', () => {
  ask(form('dialog', template), <WindowTitleContext.Provider value="Apps">{<Uninstall />}</WindowTitleContext.Provider>);
  expect([own('heading'), own('words'), own('risk'), own('from')].map((element) => element?.textContent)).toEqual([
    'Uninstall Paper?',
    'Its data goes too.',
    'Careful',
    'Apps',
  ]);
  expect(screen.getByRole('dialog', { name: 'Uninstall Paper?' })).toBe(question());
  expect(document.getElementById(question().getAttribute('aria-describedby') ?? '')?.textContent).toBe('Its data goes too.');
  const choice = screen.getByRole('switch', { name: 'Remove backups' });
  fireEvent.click(choice);
  expect(screen.getByRole('switch', { name: 'Remove backups' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByText('Uninstall it'));
  expect(yes).toHaveBeenCalledOnce();
});

test('the answers come after everything else, wherever Orbis has them', () => {
  function Update() {
    return (
      <Dialog open>
        <DialogContent kind="question" aria-describedby={undefined}>
          <DialogTitle>Update Paper</DialogTitle>
          <ActionConfirmationChoices cancelLabel="Cancel" confirmLabel="Update" onCancel={() => undefined} onConfirm={yes} />
          <p>The changes could not be loaded.</p>
        </DialogContent>
      </Dialog>
    );
  }
  render(<QuestionFormContext.Provider value={form('dialog', template)}>{<Update />}</QuestionFormContext.Provider>);
  const answer = screen.getByRole('button', { name: 'Update' });
  expect(screen.getByText('The changes could not be loaded.').compareDocumentPosition(answer)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  fireEvent.click(answer);
  expect(yes).toHaveBeenCalledOnce();
});

test('words that change or go away do so in the template too', () => {
  const shape = form('dialog', template);
  const view = ask(shape);
  const show = (element: React.ReactElement) => view.rerender(<QuestionFormContext.Provider value={shape}>{element}</QuestionFormContext.Provider>);
  show(<Uninstall text="Nothing is lost." />);
  expect(own('words')?.textContent).toBe('Nothing is lost.');
  show(<Uninstall text="" more={false} />);
  expect(own('words')).toBeNull();
});

test.each(['dialog', 'sheet'] as const)('a %s stands in front of everything, and only its own button says yes', (shape) => {
  ask(form(shape, template));
  expect(question().dataset).toMatchObject({ questionForm: shape, presentation: 'dialog' });
  expect(document.activeElement?.textContent).toBe('Cancel');
  const shade = document.querySelector('[part="dialog.backdrop"]') as HTMLElement;
  fireEvent.doubleClick(shade);
  fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
  expect(question()).toBeNull();
  expect(yes).not.toHaveBeenCalled();
});

test('the keyboard goes back to what asked', async () => {
  ask(form('dialog', template));
  fireEvent.click(screen.getByText('Cancel'));
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('Uninstall'));
});

test.each(['balloon', 'inline'] as const)('a question as %s stays beside its button, others go to the middle', (shape) => {
  const asked = form(shape);
  ask(asked);
  expect(question().dataset).toMatchObject({ questionForm: shape, presentation: 'anchored' });
  expect(question().hasAttribute('data-action-pill')).toBe(false);
  expect(screen.getByText('Uninstall it').textContent).toBe('Uninstall it');
  cleanup();
  render(
    <QuestionFormContext.Provider value={asked}>
      <Dialog open>
        <DialogContent kind="question" aria-describedby={undefined}>
          <DialogTitle>Discard?</DialogTitle>
        </DialogContent>
      </Dialog>
    </QuestionFormContext.Provider>,
  );
  expect(question().dataset).toMatchObject({ questionForm: 'dialog' });
});

test('a bar stands in the window that asks, and goes with it', () => {
  const window = (name: string, active: boolean, inside: React.ReactNode) => (
    <section className="page-window" data-active={active} aria-label={name}>
      <div className="page-window-question" />
      {inside}
    </section>
  );
  const bar = form('bar', template);
  const show = (inside: React.ReactNode) => (
    <QuestionFormContext.Provider value={bar}>
      {window('Settings', true, null)}
      {window('Apps', false, inside)}
    </QuestionFormContext.Provider>
  );
  const view = render(show(<Uninstall />));
  fireEvent.click(screen.getByRole('button', { name: 'Uninstall' }));
  expect(question().closest('section')?.getAttribute('aria-label')).toBe('Apps');
  expect(document.querySelector('[part="dialog.backdrop"]')).toBeNull();
  view.rerender(show(null));
  expect(question()).toBeNull();
  expect(yes).not.toHaveBeenCalled();
});

test('a bar without a window stands at the top of the screen', () => {
  ask(form('bar'));
  expect(question().parentElement).toBe(document.body);
});

test('a question whose template breaks is asked in the words of Orbis', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  world.broken = true;
  ask(form('dialog', template));
  expect(own('heading')).toBeNull();
  expect(screen.getByRole('heading', { name: 'Uninstall Paper?' }).hidden).toBe(false);
  expect(screen.getByText('Its data goes too.').getAttribute('part')).toBe('question.text');
  fireEvent.click(screen.getByText('Uninstall it'));
  expect(yes).toHaveBeenCalledOnce();
});

test('a form is a dialog of its own in every theme, and never a question', () => {
  function Form() {
    const anchor = useRef<HTMLButtonElement>(null);
    return (
      <Dialog open modal={false}>
        <AnchoredDialogContent kind="dialog" action anchor={anchor} aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Add a link</DialogTitle>
          </DialogHeader>
          <DialogFooter>
            <Button>Add</Button>
          </DialogFooter>
        </AnchoredDialogContent>
      </Dialog>
    );
  }
  render(
    <QuestionFormContext.Provider value={form('balloon', template)}>
      <Form />
    </QuestionFormContext.Provider>,
  );
  const dialog = document.querySelector<HTMLElement>('[part="dialog"]');
  expect(dialog?.dataset).toMatchObject({ presentation: 'dialog' });
  expect(dialog?.hasAttribute('data-question-form')).toBe(false);
  expect(document.querySelector('[part="dialog.title"]')?.textContent).toBe('Add a link');
  const [words, close] = document.querySelector('[part="dialog.title"]')?.children ?? [];
  expect(words?.childNodes).toHaveLength(1);
  expect(close?.getAttribute('part')).toBe('dialog.close');
});

test('a page that cannot be shown says so in the box of the theme, outside of every session', () => {
  world.broken = true;
  const { nodes } = checkTemplate(template, 'question');
  const themed = (message: ThemeOfLook['message']) =>
    act(() =>
      setLook({ id: 'hills', windows: false, categories: 'cards', theme: { identity: 'a', wallpaper: null, message } as unknown as ThemeOfLook }),
    );
  const problem = (
    <FallbackSurface title="Page not found" text="Check the address.">
      <Button>Open workspace</Button>
    </FallbackSurface>
  );
  themed(createMessage({ nodes, asset: () => undefined }));
  const { container } = render(problem);
  expect(own('heading')?.textContent).toBe('Page not found');
  expect(own('words')?.textContent).toBe('Check the address.');
  expect(question().contains(screen.getByRole('button', { name: 'Open workspace' }))).toBe(true);
  expect(container.querySelector('.theme-wallpaper')).not.toBeNull();
  themed(undefined);
  expect(document.querySelector('[part="question.title"]')?.textContent).toBe('Page not found');
  expect(document.querySelector('[part="question.actions"]')?.contains(screen.getByRole('button'))).toBe(true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  themed(() => {
    throw new Error('A value nobody expected');
  });
  expect(document.querySelector('[part="question.title"]')?.textContent).toBe('Page not found');
  act(() => setLook(null));
  expect(container.querySelector('.desktop-fallback-panel h1')?.textContent).toBe('Page not found');
});
