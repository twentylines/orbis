import { DotDisplay } from './bar-dots';

export const clockOf = (now: Date, hour12: boolean) =>
  new Intl.DateTimeFormat('en-GB', { hour: hour12 ? 'numeric' : '2-digit', minute: '2-digit', hour12 })
    .formatToParts(now)
    .filter(({ type }) => type === 'hour' || type === 'minute')
    .map(({ value }) => value)
    .join(':');

export type ClockRoom = { width: number; height: number; left: number; right: number; ink: string };

/** Where the clock of a bar stands. Asking makes the browser lay out the page, so pictures of the same bar ask once. */
export function clockRoom(bar: HTMLElement): ClockRoom | undefined {
  const canvas = bar.querySelector<HTMLCanvasElement>('canvas.bar-dots');
  if (!canvas || !bar.offsetWidth) return undefined;
  let left = 0;
  let right = bar.offsetWidth;
  for (const cell of bar.querySelectorAll<HTMLElement>('[data-bar-cell]')) {
    if (!cell.offsetWidth) continue;
    if (cell.dataset.barCell === 'left') left = Math.max(left, cell.offsetLeft + cell.offsetWidth);
    else right = Math.min(right, cell.offsetLeft);
  }
  return { width: bar.offsetWidth, height: bar.offsetHeight, left, right, ink: getComputedStyle(canvas).color };
}

/** The dots of a bar that is only a picture of one. */
export function drawStillClock(bar: HTMLElement, at: Date, hour12: boolean, room = clockRoom(bar)) {
  const canvas = bar.querySelector<HTMLCanvasElement>('canvas.bar-dots');
  if (!canvas || !room) return;
  const dots = new DotDisplay(canvas, room.ink);
  dots.resize(room.width, room.height);
  dots.bounds(room.left, room.right);
  dots.show({ texts: [clockOf(at, hour12)] }, true);
  dots.dispose();
}
