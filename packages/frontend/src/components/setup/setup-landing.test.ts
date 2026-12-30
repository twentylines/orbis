import { afterEach, expect, it, vi } from 'vitest';
import { enterHome } from './setup-landing';

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, 'animate');
});

it('never fades or clips what glass lies in, because the glass would lose its blur meanwhile', () => {
  document.body.innerHTML = `<header class="desktop-system-bar"><i class="desktop-system-material"></i>
    <div class="desktop-brand"><svg></svg><b>Home</b></div><div class="desktop-system-actions"><button>Tasks</button></div></header>
    <nav class="desktop-dock"><i class="desktop-dock-material"></i></nav>`;
  const moved = new Map<Element, string[]>();
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    moved.set(this, [...(moved.get(this) ?? []), ...frames.flatMap((one) => Object.keys(one))]);
    return {} as Animation;
  } as never;
  enterHome(document.querySelector('svg') as Element);
  const glass = [...document.querySelectorAll('i')];
  expect(moved.get(glass[0] as Element)).toContain('clipPath');
  for (const [element, names] of moved)
    if (glass.some((one) => one !== element && element.contains(one)))
      for (const name of ['opacity', 'clipPath', 'filter', 'mask']) expect(names).not.toContain(name);
});
