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
  copy.removeAttribute('id');
}
