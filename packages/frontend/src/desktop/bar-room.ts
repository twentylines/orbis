type Edge = 'left' | 'top' | 'right' | 'bottom';
/** The bars of a theme. They stand wherever its styles put them. */
export const themeBars = '[data-theme-bar]';
const allBars = `.desktop-system-bar, .desktop-dock, ${themeBars}`;

function edgeOf(bar: Element, { left, top, width, height }: DOMRect): Edge {
  if (bar.matches('.desktop-system-bar')) return 'top';
  if (bar.matches('.desktop-dock')) return 'bottom';
  if (width >= height) return top + height / 2 < window.innerHeight / 2 ? 'top' : 'bottom';
  return left + width / 2 < window.innerWidth / 2 ? 'left' : 'right';
}

/** The part of the screen that no bar covers. A bar around `inside` does not count. */
export function roomBetweenBars(inside?: Element | null, bars = allBars) {
  const room = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  for (const bar of document.querySelectorAll(bars)) {
    if (inside && bar.contains(inside)) continue;
    const box = bar.getBoundingClientRect();
    if (!box.width || !box.height || (box.width > window.innerWidth * 0.9 && box.height > window.innerHeight * 0.9)) continue;
    const edge = edgeOf(bar, box);
    if (edge === 'top') room.top = Math.max(room.top, box.bottom);
    else if (edge === 'left') room.left = Math.max(room.left, box.right);
    else if (edge === 'bottom') room.bottom = Math.min(room.bottom, box.top);
    else room.right = Math.min(room.right, box.left);
  }
  return room;
}
