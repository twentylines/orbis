import { starSkyOf, type StarBox, type StarSky } from './star-sky';

const cards = '.workspace-widget, .desktop-auth .card, .desktop-route-surface';
const bars = '.desktop-system-bar, .desktop-dock-main';
const faces = '.workspace-widget-material, .workspace-widget-content > section';
/** Seconds after which the first card lights up, and after which nothing of the sky is left. */
export const starsLight = 0.66;
export const starsGone = 1.36;

export function starBoxes(root: ParentNode = document) {
  return () =>
    // The bars stand in front of the cards.
    [...root.querySelectorAll<HTMLElement>(cards), ...root.querySelectorAll<HTMLElement>(bars)].map((element): StarBox => {
      const { x, y, width, height } = element.getBoundingClientRect();
      const face = element.querySelector(faces) ?? element;
      return { x, y, width, height, radius: Number.parseFloat(getComputedStyle(face).borderTopLeftRadius) || 0 };
    });
}

/** Runs once the landing is that old, also when the page is hidden and nothing is drawn. */
export function whenStars(sky: StarSky, seconds: number, then: () => void) {
  const stop = () => {
    window.clearTimeout(late);
    drop();
  };
  const run = () => {
    stop();
    then();
  };
  const late = window.setTimeout(run, seconds * 1000 + 700);
  const drop = sky.when(seconds, run);
  return stop;
}

export const landsInStars = () => Boolean(starSkyOf(document.querySelector('[data-initial-startup]'))?.landing);
