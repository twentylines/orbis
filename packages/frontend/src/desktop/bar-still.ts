import { DotDisplay } from './bar-dots';

export const clockOf = (now: Date, hour12: boolean) =>
  new Intl.DateTimeFormat('en-GB', { hour: hour12 ? 'numeric' : '2-digit', minute: '2-digit', hour12 })
    .formatToParts(now)
    .filter(({ type }) => type === 'hour' || type === 'minute')
    .map(({ value }) => value)
    .join(':');

/** The dots of a bar that is only a picture of one. */
export function drawStillClock(bar: HTMLElement, at: Date, hour12: boolean) {
  const canvas = bar.querySelector<HTMLCanvasElement>('canvas.bar-dots');
  if (!canvas || !bar.offsetWidth) return;
  let left = 0;
  let right = bar.offsetWidth;
  for (const cell of bar.querySelectorAll<HTMLElement>('[data-bar-cell]')) {
    if (!cell.offsetWidth) continue;
    if (cell.dataset.barCell === 'left') left = Math.max(left, cell.offsetLeft + cell.offsetWidth);
    else right = Math.min(right, cell.offsetLeft);
  }
  const dots = new DotDisplay(canvas);
  dots.resize(bar.offsetWidth, bar.offsetHeight);
  dots.bounds(left, right);
  dots.show({ texts: [clockOf(at, hour12)] }, true);
  dots.dispose();
}
