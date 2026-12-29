import { bouncy, gentle, setupStill } from './setup-motion';

type Letters = { size: string; width: number; letters: [left: number, width: number, text: string][] };
const running = new WeakMap<HTMLInputElement, () => void>();
export const settleSecret = (input: HTMLInputElement) => running.get(input)?.();

/** Where every sign of a field stands, read from a hidden line with the same letters. */
export function lettersOf(input: HTMLInputElement, ruler: HTMLElement): Letters {
  const hidden = input.type === 'password';
  const signs = [...input.value];
  const size = getComputedStyle(input).fontSize;
  ruler.style.fontSize = size;
  ruler.textContent = hidden ? '•'.repeat(signs.length) : input.value;
  const text = ruler.firstChild;
  const range = document.createRange();
  const start = ruler.getBoundingClientRect().x;
  let at = 0;
  return {
    size,
    width: input.offsetWidth,
    letters: text
      ? signs.map((sign) => {
          const length = hidden ? 1 : sign.length;
          range.setStart(text, at);
          at += length;
          range.setEnd(text, at);
          const { x, width } = range.getBoundingClientRect();
          return [x - start, width, hidden ? '•' : sign];
        })
      : [],
  };
}

/** The dots of a password become its letters one after the other, and back again. */
export function morphSecret(input: HTMLInputElement, before: Letters, ruler: HTMLElement, shown: boolean) {
  settleSecret(input);
  const after = lettersOf(input, ruler);
  const blank = input.parentElement;
  if (!before.letters.length || !blank || setupStill()) return;
  const layer = document.createElement('span');
  layer.className = 'setup-letters';
  layer.setAttribute('aria-hidden', 'true');
  layer.style.left = `${input.offsetLeft}px`;
  layer.style.lineHeight = `${blank.offsetHeight}px`;
  const step = Math.min(26, 300 / before.letters.length);
  before.letters.forEach(([left, width, text], index) => {
    const target = after.letters[index];
    if (!target) return;
    const [nextLeft, nextWidth, nextText] = target;
    const delay = (shown ? index : before.letters.length - 1 - index) * step;
    const move = nextLeft + nextWidth / 2 - left - width / 2;
    const letter = (content: string, x: number, size: string) => {
      const element = document.createElement('b');
      element.textContent = content;
      element.style.left = `${x}px`;
      element.style.fontSize = size;
      layer.append(element);
      return element;
    };
    letter(text, left, before.size).animate(
      [
        { transform: 'none', opacity: 1 },
        { transform: `translateX(${move}px) scale(${shown ? 0.2 : 0.35})`, opacity: 0 },
      ],
      { duration: 170, delay, easing: 'ease-in', fill: 'both' },
    );
    letter(nextText, nextLeft, after.size).animate(
      [
        { transform: `translateX(${shown ? -move * 0.45 : -move}px) translateY(${shown ? 14 : 0}px) scale(${shown ? 0.35 : 0.2})`, opacity: 0 },
        { opacity: 1, offset: 0.3 },
        { transform: 'none', opacity: 1 },
      ],
      { duration: 560, delay: delay + 70, easing: bouncy, fill: 'both' },
    );
  });
  blank.append(layer);
  input.dataset.morphing = '';
  const width = input.animate(
    [{ width: `${before.width}px` }, { width: `${after.width}px` }],
    shown ? { duration: 520, easing: gentle } : { duration: before.letters.length * step + 260, easing: 'cubic-bezier(.35, 0, .25, 1)' },
  );
  const stop = () => {
    clearTimeout(timer);
    running.delete(input);
    width.cancel();
    layer.remove();
    delete input.dataset.morphing;
  };
  const timer = setTimeout(stop, before.letters.length * step + 640);
  running.set(input, stop);
}
