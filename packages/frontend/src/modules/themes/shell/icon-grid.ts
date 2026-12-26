import type { Cell, IconGrid } from '@/desktop/desktop-icons';

type Measured = IconGrid & { cellAt: (x: number, y: number) => Cell; cells: Map<string, Cell> };

const first = (...tracks: string[]) => tracks.map(Number.parseFloat).find((size) => size > 0);
function axis(start: number, length: number, tracks: string, auto: string, gap: string, size: number) {
  const step = (first(tracks, auto) ?? size) + (Number.parseFloat(gap) || 0);
  const count = Math.max(1, Math.floor((length + (Number.parseFloat(gap) || 0) + 0.5) / step));
  return { count, at: (point: number) => Math.min(count, Math.max(1, Math.floor((point - start) / step) + 1)) };
}

/** The grid as the theme drew it, with the cell every icon stands in. */
export function measureIcons(): Measured | null {
  const place = document.querySelector<HTMLElement>('.theme-shell [part~="desktop.icons"]');
  if (!place) return null;
  const icons = [...place.querySelectorAll<HTMLElement>('[data-icon]')];
  const style = getComputedStyle(place);
  const box = place.getBoundingClientRect();
  const [left, right, top, bottom] = [style.paddingLeft, style.paddingRight, style.paddingTop, style.paddingBottom].map(
    (size) => Number.parseFloat(size) || 0,
  ) as [number, number, number, number];
  const one = icons[0]?.getBoundingClientRect();
  const across = axis(box.left + left, box.width - left - right, style.gridTemplateColumns, style.gridAutoColumns, style.columnGap, one?.width || 75);
  const down = axis(box.top + top, box.height - top - bottom, style.gridTemplateRows, style.gridAutoRows, style.rowGap, one?.height || 75);
  const cellAt = (x: number, y: number): Cell => [across.at(x), down.at(y)];
  const cells = new Map(
    icons.map((icon) => {
      const { left: x, top: y, width, height } = icon.getBoundingClientRect();
      return [icon.dataset.icon ?? '', cellAt(x + width / 2, y + Math.min(height, 20) / 2)] as const;
    }),
  );
  return { columns: across.count, rows: down.count, cellAt, cells };
}
