import { afterEach, expect, test, vi } from 'vitest';
import { limitSheet } from '../../../../scripts/limit-sheet';
import { followLimits, limitAddress, limitValues } from './own-limits';

const max = (value: string, name: string) => `min(${value},var(--limit-${name},99999px))`;
const sized = (value: string, name: string) => `max(${max(value, name)},var(--limit-least,0px))`;

test('limits corners, gaps, controls and text, and only repeats the rest', () => {
  expect(limitSheet('.a{border-radius:14px 0;padding:0 1rem;min-height:44px;color:red}')).toBe(
    `:not(#o).a{border-radius:${max('14px', 'corner')} 0;padding:0 ${max('1rem', 'gap')};min-height:${max('44px', 'control')}}`,
  );
  expect(limitSheet('.a h2{font:600 20px/1.2 Arial}.a p{font-size:15px}')).toBe(
    `:not(#o).a h2{font-weight:var(--limit-bold,600);font-size:${sized('20px', 'heading')}}:not(#o).a p{font-size:${sized('15px', 'text')}}`,
  );
  expect(limitSheet('.a{border-radius:50%;margin:0 auto;height:100%;width:44px}')).toBe(
    ':not(#o).a{border-radius:50%;margin:0 auto;height:100%;width:44px}',
  );
});

test('writes plain letters where a theme asks for them', () => {
  expect(limitSheet('.a{font-weight:720;letter-spacing:-.55px}.b{font:540 1em/1 Arial}.c{font-weight:inherit}')).toBe(
    `:not(#o).a{font-weight:var(--limit-bold,720);letter-spacing:var(--limit-letters,-.55px)}:not(#o).b{font-weight:var(--limit-plain,540);font-size:${sized('1em', 'text')}}:not(#o).c{font-weight:inherit}`,
  );
  expect(limitValues({ letters: false })).toBe(':root{--limit-letters:normal;--limit-bold:700;--limit-plain:400}');
  expect(limitValues({ letters: false, text: 11 })).toBe(
    ':root{--limit-text:11px;--limit-letters:normal;--limit-bold:700;--limit-plain:400;--limit-least:11px}',
  );
});

test('keeps the order between rules: what is not changed is repeated with the same priority', () => {
  expect(limitSheet('button.a:hover{border-radius:8px!important}:root[data-x] .a{border-radius:0}*{gap:inherit}')).toBe(
    `button:not(#o).a:hover{border-radius:${max('8px', 'corner')} !important}:not(#o):root[data-x] .a{border-radius:0}*:not(#o){gap:inherit}`,
  );
});

test('leaves room that was measured, pictures, scenes and movements alone', () => {
  const kept = '.a{padding-top:calc(var(--bar-height) + 8px)}.search input{padding-left:40px}.logo{height:48px}';
  expect(limitSheet(`${kept}@keyframes x{to{border-radius:9px}}.orbis-startup-card{padding:40px}`)).toBe(
    ':not(#o).a{padding-top:calc(var(--bar-height) + 8px)}:not(#o).search input{padding-left:40px}:not(#o).logo{height:48px}',
  );
});

test('takes soft shadows, not rings', () => {
  expect(
    limitSheet('.a{box-shadow:0 0 0 2px red}.b{box-shadow:0 8px 20px #0003, 0 0 0 1px red}@media (width<600px){.c{text-shadow:0 1px 3px #000}}'),
  ).toBe(
    ':not(#o).a{box-shadow:0 0 0 2px red}:not(#o).b{box-shadow:var(--limit-shadow,0 8px 20px #0003, 0 0 0 1px red)}@media (width<600px){:not(#o).c{text-shadow:var(--limit-shadow,0 1px 3px #000)}}',
  );
});

test('ends what moves once at once, and leaves alone what turns while work goes on', () => {
  const over = (value: string) => `var(--limit-time,${value})`;
  expect(
    limitSheet(
      '.a{animation:in 220ms cubic-bezier(.2,.7,.2,1) 40ms both}.b{animation:turn 1s linear infinite}.c{transition:opacity .2s,transform var(--x-duration) ease}.d{transition:none;animation-duration:90ms}',
    ),
  ).toBe(
    `:not(#o).a{animation-duration:${over('220ms')};animation-delay:${over('40ms')}}:not(#o).b{animation-duration:1s;animation-delay:0s}:not(#o).c{transition-duration:${over('.2s')},${over('var(--x-duration)')};transition-delay:${over('0s')},${over('0s')}}:not(#o).d{animation-duration:${over('90ms')}}`,
  );
  expect(limitValues({}, true)).toBe(':root{--limit-time:.01ms}');
});

test('writes only the limits a theme sets, and small controls only for a pointer', () => {
  expect(limitValues({})).toBe(':root{}');
  expect(limitValues({ corner: 0, shadow: false })).toBe(':root{--limit-corner:0px;--limit-shadow:none}');
  expect(limitValues({ shadow: true, control: 23 })).toBe(':root{}@media (pointer: fine) and (min-width: 761px){:root{--limit-control:23px}}');
});

const own = () =>
  [...document.head.querySelectorAll('link')].filter((link) => link.hasAttribute('data-orbis-limits')).map((link) => link.getAttribute('href'));
const sheet = (name: string) => Object.assign(document.createElement('link'), { rel: 'stylesheet', href: `/assets/${name}.css` });
afterEach(() => document.head.replaceChildren());

test('follows the stylesheets of the document in their order and leaves nothing behind', async () => {
  expect(limitAddress('https://other.example/x.css')).toBe('https://other.example/x.css');
  const [a, b, c] = [sheet('a-12345678'), sheet('b-12345678'), sheet('c-12345678')];
  document.head.append(a, c);
  const limits = followLimits(document);
  expect(own()).toEqual(['/assets/limits.a-12345678.css?', '/assets/limits.c-12345678.css?']);
  a.after(b);
  await vi.waitFor(() =>
    expect(own()).toEqual(['/assets/limits.a-12345678.css?', '/assets/limits.b-12345678.css?', '/assets/limits.c-12345678.css?']),
  );
  const waits = () => [...document.head.querySelectorAll('link[data-orbis-limits]')].map((link) => link.getAttribute('media'));
  expect(waits()).toEqual(['not all', 'not all', 'not all']);
  limits.apply();
  expect(waits()).toEqual([null, null, null]);
  c.remove();
  await vi.waitFor(() => expect(own()).toHaveLength(2));
  limits.stop();
  expect(own()).toEqual([]);
});
