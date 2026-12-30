import { barArrivalEvent } from '@/desktop/bar-context';
import { bouncy, gentle, swoop, trail } from './setup-motion';

const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Home behind the setup, once everything on it stands still. */
export async function settledHome(started: () => boolean, limit = 12_000) {
  const until = performance.now() + limit;
  const ready = () => started() && find('.workspace[data-startup-ready="true"]') && find('.desktop-brand svg');
  while (!ready() && performance.now() < until) await frame();
  return find('.desktop-brand svg');
}

/** The dark sky opens around the mark, and Home lies behind it. */
export function openHome(wall: HTMLElement, x: number, y: number) {
  wall.style.setProperty('--setup-x', `${x}px`);
  wall.style.setProperty('--setup-y', `${y}px`);
  wall.dataset.opening = '';
  wall.animate([{ '--setup-hole': '0px' }, { '--setup-hole': `${Math.hypot(x, y) + 340}px` }] as Keyframe[], {
    duration: 1250,
    easing: 'cubic-bezier(.5, 0, .3, 1)',
    fill: 'forwards',
  });
}

/** The top bar unrolls out of the mark that landed in it, and the cards of Home come in like the ones of the setup. */
export function enterHome(logo: Element) {
  delete document.documentElement.dataset.orbisSetupEnding;
  const bar = find('.desktop-system-bar');
  if (bar) {
    const { x, width } = bar.getBoundingClientRect();
    const mark = logo.getBoundingClientRect();
    const round = getComputedStyle(bar).borderRadius;
    const start = 2 * (mark.x + mark.width / 2 - x);
    logo.animate([{ opacity: 0 }, { opacity: 0, offset: 0.55 }, { opacity: 1 }], { duration: 260 });
    // Fading or clipping the bar itself would take the blur from the glass inside of it, so only the glass is clipped.
    const material = bar.querySelector<HTMLElement>('.desktop-system-material');
    const glass = material && getComputedStyle(material).display !== 'none' ? material : bar;
    glass.animate([{ clipPath: `inset(0 ${width - start}px 0 0 round ${round})` }, { clipPath: `inset(0 0px 0 0 round ${round})` }], {
      duration: 800,
      delay: 100,
      easing: gentle,
      fill: 'backwards',
    });
    if (glass !== bar) bar.animate([{ boxShadow: 'none' }, { boxShadow: 'none', offset: 0.7 }, {}], { duration: 1020 });
    // The dots of the setup made the mark. They run on into the bar and become the time.
    window.dispatchEvent(new CustomEvent(barArrivalEvent, { detail: start / 2 }));
    const parts = bar.querySelectorAll('.desktop-brand > :not(svg, .orbis-logo), .desktop-current, .desktop-system-actions > *');
    parts.forEach((part, index) => {
      part.animate([{ opacity: 0, translate: '-18px 0' }, { opacity: 1, offset: 0.4 }, { translate: '0 0' }], {
        duration: 700,
        // The dots pass where the words come up.
        delay: part.closest('.desktop-system-actions') ? 260 + index * 60 : 430 + index * 60,
        easing: bouncy,
        fill: 'backwards',
      });
    });
  }
  const greeting = find('.workspace-heading');
  if (greeting) trail(greeting, 60, 240);
  const widgets = [...document.querySelectorAll<HTMLElement>('.workspace .workspace-widget')].filter(({ offsetWidth }) => offsetWidth > 0);
  widgets.forEach((widget, index) => {
    swoop(widget, Math.min(index * 80, 480));
  });
  find('.desktop-dock')?.animate([{ transform: 'translateY(calc(100% + 40px))' }, { transform: 'none' }], {
    duration: 820,
    delay: 420,
    easing: bouncy,
    fill: 'backwards',
  });
}
