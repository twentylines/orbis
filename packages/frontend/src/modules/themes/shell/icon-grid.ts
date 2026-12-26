import type { Cell, IconGrid } from '@/desktop/desktop-icons';

type Measured = IconGrid & { cellAt: (x: number, y: number) => Cell; cells: Map<string, Cell> };

const first = (...tracks: string[]) => tracks.map(Number.parseFloat).find((size) => size > 0);
function axis(start: number, length: number, tracks: string, auto: string, gap: string, size: number) {
  const step = (first(tracks, auto) ?? size) + (Number.parseFloat(gap) || 0);
  const count = Math.max(1, Math.floor((length + (Number.parseFloat(gap) || 0) + 0.5) / step));
  return { count, step, at: (point: number) => Math.min(count, Math.max(1, Math.floor((point - start) / step) + 1)) };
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
  const blocked = [...document.querySelectorAll('.desktop-widgets [data-desk-widget]')].flatMap((widget) => {
    const covers = widget.getBoundingClientRect();
    return Array.from(
      { length: across.count * down.count },
      (_none, at): Cell => [(at % across.count) + 1, Math.floor(at / across.count) + 1],
    ).filter(([column, row]) => {
      const [x, y] = [box.left + left + (column - 1) * across.step, box.top + top + (row - 1) * down.step];
      return x + 1 < covers.right && covers.left + 1 < x + (one?.width || 75) && y + 1 < covers.bottom && covers.top + 1 < y + (one?.height || 75);
    });
  });
  return { columns: across.count, rows: down.count, blocked, cellAt, cells };
}
