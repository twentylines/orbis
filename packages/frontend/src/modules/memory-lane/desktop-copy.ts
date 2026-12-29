import { showKeptPictures } from '@/lib/private-files';

const inherited = [
  'font-family',
  'font-size',
  'line-height',
  'color',
  'letter-spacing',
  'color-scheme',
  '-webkit-font-smoothing',
  'user-select',
] as const;

export const liveDesktop = () => document.querySelector<HTMLElement>('#root .desktop');

/** A copy sits outside the page, so it takes over what the page inherits around it. */
export function surroundLike(live: Element, element: HTMLElement, mode?: string) {
  const around = getComputedStyle(live.parentElement ?? document.body);
  for (const name of inherited) element.style.setProperty(name, around.getPropertyValue(name));
  element.dataset.bsTheme = mode ?? live.closest('[data-bs-theme]')?.getAttribute('data-bs-theme') ?? 'light';
}

/** Takes out of a copy what may be in the page only once, or plays by itself. */
export function stripCopy(copy: HTMLElement) {
  for (const node of copy.querySelectorAll('script, iframe, video')) node.remove();
  for (const node of copy.querySelectorAll('[id]')) node.removeAttribute('id');
  for (const node of copy.querySelectorAll('[data-ml-enter]')) node.removeAttribute('data-ml-enter');
  for (const node of copy.querySelectorAll<HTMLElement>('[style*="translate3d"]'))
    node.style.transform = node.style.transform.replace(/translate3d\(([^,()]+), ([^,()]+), 0(?:px)?\)/g, 'translate($1, $2)');
  copy.removeAttribute('id');
}

/** What a frame with a picture of a Home shows. */
export const pictured = new WeakMap<Element, HTMLElement>();
/** A page inside a page is not copied with it, so its copy gets what the page shows. */
export function copyPicture(original: Element, copy: Element) {
  const desktop = pictured.get(original);
  if (!desktop || !(original instanceof HTMLIFrameElement)) return;
  const picture = document.createElement('div');
  picture.className = 'ml-now-copy ml-past-copy';
  picture.style.cssText = original.style.cssText;
  const live = liveDesktop();
  if (live) surroundLike(live, picture, desktop.dataset.desktopMode);
  picture.append(desktop.cloneNode(true));
  showKeptPictures(picture);
  copy.replaceWith(picture);
}
