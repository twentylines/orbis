import { globeOf, type Globe } from './globe';

const cards = '.workspace-heading, .workspace-widget, .workspace-all-hidden, .desktop-auth .card, .desktop-route-surface';
const bars = '.desktop-system-bar, .desktop-dock-main';
/** Seconds after which the page is first seen in the ball, and after which nothing of the ball is left. */
export const globeShows = 0.4;
export const globeGone = 1.4;

/** Paints the wallpaper as this page shows it, so that it can be seen in the ball. */
async function wallpaperOf(page: ParentNode) {
  const layer = page.querySelector<HTMLElement>('.desktop > .desktop-wallpaper-layer, .desktop-auth > .desktop-wallpaper-layer');
  const image = layer?.querySelector<HTMLImageElement>('img[data-wallpaper-displayed]') ?? layer?.querySelector('img');
  if (!layer || !image?.complete || !image.naturalWidth) return null;
  const [width, height] = [innerWidth, innerHeight];
  const scale = Math.min(devicePixelRatio, 2, Math.sqrt(2_000_000 / (width * height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext('2d');
  if (!context) return null;
  const { objectFit, objectPosition, filter } = getComputedStyle(image);
  const fits = [width / image.naturalWidth, height / image.naturalHeight] as const;
  const zoom = objectFit === 'contain' ? Math.min(...fits) : Math.max(...fits);
  const [wide, high] = objectFit === 'fill' ? [width, height] : [image.naturalWidth * zoom, image.naturalHeight * zoom];
  const [left = 50, top = 0] = objectPosition.split(' ').map(Number.parseFloat);
  // Painting the element itself would read the whole picture again while the ball moves.
  const file = await (await fetch(image.currentSrc || image.src)).blob();
  const size = Math.min(1, (wide * scale) / image.naturalWidth);
  const bitmap = await createImageBitmap(file, {
    resizeWidth: Math.max(1, Math.round(image.naturalWidth * size)),
    resizeHeight: Math.max(1, Math.round(image.naturalHeight * size)),
    resizeQuality: 'medium',
  });
  context.scale(scale, scale);
  if (filter !== 'none') context.filter = filter;
  context.drawImage(bitmap, ((width - wide) * left) / 100, ((height - high) * top) / 100, wide, high);
  context.filter = 'none';
  bitmap.close();
  for (const cover of layer.querySelectorAll('.desktop-wallpaper-hue, .desktop-wallpaper-shade, .desktop-wallpaper-dim')) {
    context.globalCompositeOperation = cover.matches('.desktop-wallpaper-hue') ? 'color' : 'source-over';
    context.fillStyle = getComputedStyle(cover).backgroundColor;
    context.fillRect(0, 0, width, height);
  }
  return canvas;
}

const animations: Animation[] = [];
/** Puts everything where it stays. */
export function settleInside() {
  for (const animation of animations.splice(0)) animation.cancel();
}
/** The page comes closer together with the ball it is in. */
function comeCloser() {
  settleInside();
  const timing: KeyframeAnimationOptions = { duration: 1100, delay: 250, easing: 'cubic-bezier(.3, 1.55, .5, 1)', fill: 'backwards' };
  for (const card of document.querySelectorAll<HTMLElement>(cards)) {
    if (card.parentElement?.closest(cards) || typeof card.animate !== 'function') continue;
    const { left, top } = card.getBoundingClientRect();
    // A widget that is moved holds its fixed wallpaper itself, so that has to stay where it was.
    const still = {
      transformOrigin: `${innerWidth / 2 - left}px ${innerHeight / 2 - top}px`,
      '--widget-wallpaper-inset': `${-top}px auto auto ${-left}px`,
    };
    animations.push(
      card.animate(
        [
          { ...still, scale: 0.84 },
          { ...still, scale: 1 },
        ],
        timing,
      ),
    );
  }
  // What stands in the bars is measured on the screen, so they keep their size.
  for (const bar of document.querySelectorAll<HTMLElement>(bars)) {
    if (typeof bar.animate !== 'function') continue;
    const { top, height } = bar.getBoundingClientRect();
    const inwards = (innerHeight / 2 - top - height / 2) * 0.09;
    animations.push(bar.animate([{ transform: `translateY(${inwards}px)` }, { transform: 'translateY(0)' }], { ...timing, composite: 'add' }));
  }
  for (const animation of animations) {
    animation.id = 'orbis-globe-inside';
    animation.pause();
  }
}

/** The ball opens to the page behind it. */
export function openGlobe(ball: Globe) {
  comeCloser();
  ball.open(wallpaperOf(document), (seconds) => {
    for (const animation of animations) animation.currentTime = seconds * 1000;
  });
  whenGlobe(ball, globeGone, settleInside);
}

/** Runs once the ball has been opening for that long, also when the page is hidden and nothing is drawn. */
export function whenGlobe(ball: Globe, seconds: number, then: () => void) {
  const stop = () => {
    window.clearTimeout(late);
    drop();
  };
  const run = () => {
    stop();
    then();
  };
  const late = window.setTimeout(run, seconds * 1000 + 700);
  const drop = ball.when(seconds, run);
  return stop;
}

export const insideGlobe = () => Boolean(globeOf(document.querySelector('[data-initial-startup]'))?.opening);
