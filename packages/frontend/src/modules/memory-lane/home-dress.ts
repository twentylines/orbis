import { showKeptPictures } from '@/lib/private-files';
import { greetingForHour, homeDate } from '@/modules/dashboard/pages/home-greeting-time';

function setText(desktop: HTMLElement, selector: string, text: string) {
  const element = desktop.querySelector(selector);
  if (element && element.textContent !== text) element.textContent = text;
}

/** A drawn Home may belong to several moments, so what only the time tells apart is written into the copy. */
export function dressHome(desktop: HTMLElement, at: number) {
  const date = new Date(at);
  setText(desktop, '.workspace-greeting h1', greetingForHour(date.getHours()));
  setText(desktop, '.workspace-greeting time', homeDate(date));
  showKeptPictures(desktop);
}
