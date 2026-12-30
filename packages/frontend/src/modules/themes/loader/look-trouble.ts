import { lookBroke } from '../active-look';
import { currentCover } from '../session/session-cover';

/** Whether scrolling can bring this point of the element into the window. */
function scrollsIntoView(element: Element, x: number, y: number) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const page = parent === document.documentElement;
    const { overflowX, overflowY } = getComputedStyle(parent);
    const box = page ? { left: 0, top: 0 } : parent.getBoundingClientRect();
    const [left, top] = [x - box.left + parent.scrollLeft, y - box.top + parent.scrollTop];
    const across = page || /auto|scroll/.test(overflowX) ? left > 0 && left < parent.scrollWidth : x >= 0 && x <= innerWidth;
    const down = page || /auto|scroll/.test(overflowY) ? top > 0 && top < parent.scrollHeight : y >= 0 && y <= innerHeight;
    const scrolls = parent.scrollHeight > parent.clientHeight + 1 || parent.scrollWidth > parent.clientWidth + 1;
    if (scrolls && across && down && (page || /auto|scroll/.test(`${overflowX}${overflowY}`))) return true;
  }
  return false;
}

/** Seen, and nothing lies over it. */
export function isReachable(element: Element) {
  if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  const { left, top, width, height } = element.getBoundingClientRect();
  if (width < 8 || height < 8) return false;
  const [x, y] = [left + width / 2, top + height / 2];
  if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return scrollsIntoView(element, x, y);
  const hit = document.elementFromPoint(x, y);
  if (!hit) return false;
  // A button that waits for the fields lets the pointer through to what it stands on.
  return element.contains(hit) || Boolean(hit.closest('label')?.contains(element)) || (element.matches(':disabled') && hit.contains(element));
}

const busy = '.orbis-startup-overlay, [data-orbis-first-screen], [role="dialog"], [role="alertdialog"], [role="menu"], dialog[open]';
const fields = 'input:not([type="hidden"], [type="checkbox"], [type="radio"], [type="file"], [aria-hidden="true"]), button[type="submit"]';
const controls = 'button, a[href], input, select, textarea, [role="button"]';
/**
 * Whether a look keeps somebody from signing in, or from using anything at all. Undefined while that cannot be told, because
 * Orbis starts, asks something or is out of sight.
 */
export function hasTrouble(): boolean | undefined {
  if (document.visibilityState === 'hidden' || currentCover() || document.querySelector(busy)) return undefined;
  const signIn = document.querySelector('.desktop-auth:not([inert])');
  if (signIn) {
    // A locked device has nothing to press.
    if (signIn.querySelector('[data-auth-stage="locked"][data-active="true"]')) return false;
    // The other steps, such as a new password, stand beside the one on the screen.
    const shown = (wanted: string) => [...signIn.querySelectorAll(wanted)].filter((element) => !element.closest('[inert]'));
    const needed = shown(fields);
    return needed.length ? !needed.every(isReachable) : !shown(controls).some(isReachable);
  }
  const workspace = document.querySelector('.desktop');
  if (!workspace) return undefined;
  return ![...document.querySelectorAll(controls)].some((control) => !control.closest('[data-orbis-way-back]') && isReachable(control));
}

/** Tells when a look gets into trouble, and when that is over. One bad moment, such as something flying in, is none. */
export function watchTrouble(tell: (trouble: boolean) => void) {
  let [broken, bad, told] = [false, 0, false];
  const look = () => {
    const trouble = broken || hasTrouble();
    if (trouble === undefined) return;
    bad = trouble ? bad + 1 : 0;
    const now = broken || bad > 1;
    if (now === told) return;
    told = now;
    tell(now);
  };
  const broke = () => {
    broken = true;
    look();
  };
  const timer = window.setInterval(look, 700);
  window.addEventListener(lookBroke, broke);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener(lookBroke, broke);
  };
}

/** Three times Esc is the way out for somebody who cannot use the page. */
export function watchEscape(asked: () => void) {
  let pressed: number[] = [];
  const key = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') {
      pressed = [];
      return;
    }
    if (event.repeat) return;
    pressed = [...pressed.filter((at) => event.timeStamp - at < 1000), event.timeStamp];
    if (pressed.length < 3) return;
    pressed = [];
    asked();
  };
  window.addEventListener('keydown', key, true);
  return () => window.removeEventListener('keydown', key, true);
}
