import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type Look, setLook } from '../active-look';
import { sureInAnyTheme } from './plain-question';

let shadow: ShadowRoot | undefined;
const wear = (isReviewed: boolean) => setLook({ id: 'hills', windows: false, categories: 'cards', theme: { name: 'Hills', isReviewed } } as Look);
const question = { title: 'Run a command as root', code: 'rm -r /srv/old', warnings: ['It cannot be undone.'], yes: 'Run' };
beforeEach(() => {
  shadow = undefined;
  const attach = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
    shadow = attach.call(this, init);
    return shadow;
  });
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
});
afterEach(() => {
  setLook(null);
  document.body.replaceChildren();
  vi.restoreAllMocks();
});
const press = (name: string) =>
  Array.from(shadow?.querySelectorAll('button') ?? [])
    .find(({ textContent }) => textContent === name)
    ?.click();

test('asks nothing more in the look of Orbis and in themes from the store', async () => {
  expect(await sureInAnyTheme(question)).toBe(true);
  wear(true);
  expect(await sureInAnyTheme(question)).toBe(true);
  expect(shadow).toBeUndefined();
});

test('shows the exact command out of reach of any other theme, and only its own button allows it', async () => {
  wear(false);
  const answer = sureInAnyTheme(question);
  const host = document.body.lastElementChild as HTMLElement;
  expect(host.shadowRoot).toBeNull();
  expect(host.style.getPropertyPriority('display')).toBe('important');
  expect(shadow?.querySelector('pre')?.textContent).toBe('rm -r /srv/old');
  expect(shadow?.textContent).toContain('It cannot be undone.');
  press('Run');
  expect(await answer).toBe(true);
  expect(host.isConnected).toBe(false);
  const refused = sureInAnyTheme(question);
  press('Cancel');
  expect(await refused).toBe(false);
  const left = sureInAnyTheme(question);
  shadow?.querySelector('dialog')?.dispatchEvent(new Event('cancel', { cancelable: true }));
  expect(await left).toBe(false);
});
