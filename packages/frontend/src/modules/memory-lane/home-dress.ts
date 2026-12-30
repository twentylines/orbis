import { drawStillClock } from '@/desktop/bar-still';
import { showKeptPictures } from '@/lib/private-files';
import { greetingForHour, homeDate } from '@/modules/dashboard/pages/home-greeting-time';

function setText(desktop: HTMLElement, selector: string, text: string) {
  const element = desktop.querySelector(selector);
  if (element && element.textContent !== text) element.textContent = text;
}

/** The dots of the bar can only be drawn once it stands in a page. */
export function dressClock(desktop: ParentNode, at: number) {
  const bar = desktop.querySelector<HTMLElement>('.desktop-system-bar');
  if (bar) drawStillClock(bar, new Date(at), bar.closest<HTMLElement>('.desktop')?.dataset.timeFormat !== '24h');
  return bar?.querySelector<HTMLCanvasElement>('canvas.bar-dots') ?? null;
}

/** A drawn Home may belong to several moments, so what only the time tells apart is written into the copy. */
export function dressHome(desktop: HTMLElement, at: number) {
  const date = new Date(at);
  setText(desktop, '.workspace-greeting h1', greetingForHour(date.getHours()));
  setText(desktop, '.workspace-greeting time', homeDate(date));
  dressClock(desktop, at);
  showKeptPictures(desktop);
}
