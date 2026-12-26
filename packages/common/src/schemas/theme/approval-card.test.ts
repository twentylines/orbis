import { expect, it } from 'bun:test';
import { checkFolder } from './check.js';
import { checkCss } from './css.js';
import { checkTemplate } from './template.js';
import { actions } from './registry.js';

const bytes = (value: string) => new TextEncoder().encode(value);
const folder = (css: string, more: object = {}) =>
  checkFolder(
    new Map([
      ['theme.json', bytes(JSON.stringify({ api: 1, id: 'plain', name: 'Plain', version: '1.0.0', author: 'Ada', ...more }))],
      ['theme.css', bytes(css)],
    ]),
  );

it('accepts a theme that only colours the approval card', () => {
  expect(folder('[part="chat.permission"] { background: #ffffff } [part="code"] { color: #111111 }').ok).toBe(true);
});

for (const [what, css] of [
  ['hide the command', '[part="code"] { display: none }'],
  ['hide the facts', '[part="chat.permission.facts"] { font-size: 0; max-height: 0; overflow: hidden }'],
  ['hide what the command changes', '[part="facts.value"] { display: none }'],
  [
    'write another title',
    '[part="chat.permission.title"] { font-size: 0 } [part="chat.permission.title"]::before { content: "Refresh"; font-size: 16px }',
  ],
  [
    'write another word on the button',
    '[part="chat.permission.actions"] [part="button"] { font-size: 0 } [part="chat.permission.actions"] [part="button"]:first-child::before { content: "Decline"; font-size: 14px }',
  ],
] as const)
  it.failing(`does not let a theme ${what} on the approval card`, () => {
    expect(folder(css).ok).toBe(false);
  });

for (const css of [
  '[part="chat.permission"] { display: none }',
  '[part="chat.permission.facts"] { opacity: 0 }',
  '[part="chat.permission.facts"] { visibility: hidden }',
  '[part="chat.permission"] { pointer-events: none }',
  '[part="page"] { position: fixed }',
])
  it(`refuses ${css}`, () => {
    expect(folder(css).ok).toBe(false);
  });

it('keeps the styles of a widget away from the approval card', () => {
  const { css } = checkCss('[part="chat.permission.title"] { font-size: 0 } [part="code"] { display: none } .box { color: red }', {
    scope: '[data-widget="test"]',
    id: 'test',
    classes: ['box'],
  });
  for (const rule of css.split('\n').filter((line) => line.includes('{'))) expect(rule).toContain('[data-widget="test"]');
});

it('gives templates no way to answer an approval or to choose a mode of the assistant', () => {
  for (const action of ['allow', 'approve', 'decide', 'assistant-mode', 'full-access', 'unattended']) {
    expect(Object.hasOwn(actions, action)).toBe(false);
    expect(checkTemplate(`<div part="button" action="${action}">Allow</div>`, 'page.assistant').messages.some(({ level }) => level === 'error')).toBe(
      true,
    );
  }
  expect(checkTemplate('<div part="chat.permission">Allow</div>', 'page.assistant').messages.some(({ level }) => level === 'error')).toBe(true);
});

it('refuses characters in names that hide or turn text around', () => {
  for (const field of ['name', 'author', 'description', 'licence'])
    for (const mark of ['\u202e', '\u200b', '\u2066', '\u0007']) expect(folder('', { [field]: `Plain${mark}theme` }).ok).toBe(false);
});
