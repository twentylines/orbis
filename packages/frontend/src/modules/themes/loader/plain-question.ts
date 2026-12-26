import { currentLook } from '../active-look';

/**
 * A question that no theme can restyle, cover or word differently. It stands in its own closed tree in the top layer of
 * the browser, because a theme from outside the store may make a command look like something harmless.
 */
type PlainQuestion = { title: string; facts?: { label: string; value: string }[]; code?: string; warnings?: string[]; yes: string };

const style = `
:host { all: initial; }
* { box-sizing: border-box; font: 500 15px/1.45 system-ui, sans-serif; }
dialog { --ink: #16211f; --quiet: #55625e; --line: rgb(22 33 31 / .16); --well: rgb(22 33 31 / .07); width: min(480px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow: auto; margin: auto; padding: 20px; border: 1px solid var(--line); border-radius: 22px; color: var(--ink); background: rgb(250 252 249 / .86); backdrop-filter: blur(24px) saturate(1.3); box-shadow: 0 18px 60px rgb(0 0 0 / .35); }
dialog[open] { display: grid; gap: 16px; animation: grow .42s cubic-bezier(.3, 1.45, .5, 1); }
dialog::backdrop { background: rgb(8 12 11 / .45); animation: dim .2s ease-out; }
h2, p, dl, dd, pre { margin: 0; }
h2 { font-size: 18px; font-weight: 650; overflow-wrap: anywhere; }
dl { display: grid; gap: 10px; }
dt, .note { color: var(--quiet); font-size: 13px; }
dd { white-space: pre-wrap; overflow-wrap: anywhere; }
pre { padding: 12px; border-radius: 12px; background: var(--well); font: 500 13px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
.actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
button { appearance: none; cursor: pointer; min-height: 44px; padding: 0 16px; border: 0; border-radius: 14px; color: var(--ink); background: var(--well); font-weight: 600; }
.yes { color: #f5f8f2; background: #22312e; }
button:focus-visible { outline: 3px solid #2f9c86; outline-offset: 2px; }
@keyframes grow { from { opacity: 0; transform: scale(.86); } }
@keyframes dim { from { opacity: 0; } }
@media (prefers-color-scheme: dark) {
  dialog { --ink: #f5f8f2; --quiet: #a9b7b2; --line: rgb(245 248 242 / .16); --well: rgb(245 248 242 / .1); background: rgb(24 33 31 / .84); }
  .yes { color: #16211f; background: #f5f8f2; }
}
@media (prefers-reduced-motion: reduce) { dialog[open], dialog::backdrop { animation: none; } }
`;

const make = <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, text = '', className = '') => {
  const element = document.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  return element;
};

let waiting: (() => void) | undefined;

function ask({ title, facts = [], code, warnings = [], yes }: PlainQuestion): Promise<boolean> {
  waiting?.();
  const host = make('div');
  host.style.cssText = 'all: initial !important; display: block !important;';
  const shadow = host.attachShadow({ mode: 'closed' });
  const sheet = make('style', style);
  const dialog = make('dialog');
  if (typeof dialog.showModal !== 'function') {
    const rows = facts.map(({ label, value }) => `${label}: ${value}`);
    return Promise.resolve(window.confirm([title, ...rows, code, ...warnings].filter(Boolean).join('\n\n')));
  }
  const heading = make('h2', title);
  heading.id = 'title';
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.append(heading);
  if (code) dialog.append(make('pre', code));
  const rows = [...facts, ...(warnings.length ? [{ label: 'Effect', value: warnings.join(' ') }] : [])];
  if (rows.length) {
    const list = make('dl');
    for (const { label, value } of rows) {
      const row = make('div');
      row.append(make('dt', label), make('dd', value));
      list.append(row);
    }
    dialog.append(list);
  }
  const actions = make('div', '', 'actions');
  const allow = make('button', yes, 'yes');
  const cancel = make('button', 'Cancel');
  cancel.autofocus = true;
  actions.append(allow, cancel);
  dialog.append(make('p', 'Your theme is not from the store, so Orbis asks you here itself.', 'note'), actions);
  shadow.append(sheet, dialog);
  document.body.append(host);
  return new Promise((resolve) => {
    const end = (answer: boolean) => {
      waiting = undefined;
      host.remove();
      resolve(answer);
    };
    waiting = () => end(false);
    allow.addEventListener('click', () => end(true));
    cancel.addEventListener('click', () => end(false));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      end(false);
    });
    dialog.addEventListener('close', () => host.isConnected && end(false));
    dialog.showModal();
  });
}

/** True at once in the look of Orbis and in themes from the store, whose styles somebody has looked at. */
export function sureInAnyTheme(question: PlainQuestion): Promise<boolean> {
  const theme = currentLook()?.theme;
  return !theme || theme.isReviewed ? Promise.resolve(true) : ask(question);
}
