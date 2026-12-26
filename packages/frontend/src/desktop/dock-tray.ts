import { dockTile } from './dock-geometry';
import { prefersReducedMotion } from './motion-setting';
import { Spring } from './spring';

type Tile = { node: HTMLElement; scale: Spring; flying: boolean };

const slots = new WeakMap<Element, (button: HTMLElement) => DOMRect | undefined>();

// The tray slot an app will occupy once the current layout settles.
export function dockTraySlot(button: HTMLElement) {
  const dock = button.closest('.desktop-dock');
  return dock ? slots.get(dock)?.(button) : undefined;
}

export function createDockTray(dock: HTMLElement, slot: (index: number) => DOMRect, changed: () => void) {
  const tiles = new Map<HTMLElement, Tile>();
  const locate = (button: HTMLElement) => {
    const tile = button.closest<HTMLElement>('.app-tray-item');
    if (!tile) return undefined;
    // A window sets off before the menu bar has heard of its new icon, which still stands in the corner of the bar.
    if (!tiles.has(tile)) changed();
    const index = [...tiles.keys()].indexOf(tile);
    return index < 0 ? undefined : slot(index);
  };
  slots.set(dock, locate);
  return {
    get size() {
      return tiles.size;
    },
    sync() {
      const ordered = [...dock.querySelectorAll<HTMLElement>('.app-tray-item')].map((node): Tile => {
        const flying = Boolean(node.querySelector('[data-flying]'));
        const tile = tiles.get(node) ?? { node, flying, scale: new Spring(1, 420, 26) };
        if (tile.flying && !flying && !prefersReducedMotion()) tile.scale.velocity = 5;
        tile.flying = flying;
        return tile;
      });
      tiles.clear();
      for (const tile of ordered) tiles.set(tile.node, tile);
    },
    step(seconds: number, still: boolean) {
      let busy = false;
      for (const { scale } of tiles.values()) busy = scale.step(seconds, still) || busy;
      return busy;
    },
    hover(node: HTMLElement, over: boolean) {
      const tile = tiles.get(node);
      if (tile) tile.scale.target = over ? 1.08 : 1;
    },
    draw(box: { left: number; top: number; width: number; height: number; opacity: number }, inset: number, size: number, pitch: number) {
      const tray = dock.querySelector<HTMLElement>('.orbis-app-tray');
      if (!tray) return;
      tray.style.width = `${box.width}px`;
      tray.style.height = `${box.height}px`;
      tray.style.transform = `translate3d(${box.left}px, ${box.top}px, 0)`;
      tray.style.opacity = String(box.opacity);
      let index = 0;
      for (const { node, scale } of tiles.values()) {
        const offset = inset + index * (size + pitch) + (size - dockTile) / 2;
        node.style.transform = `translate3d(${offset}px, ${(box.height - dockTile) / 2}px, 0) scale(${(scale.value * size) / dockTile})`;
        index++;
      }
    },
    dispose() {
      if (slots.get(dock) === locate) slots.delete(dock);
    },
  };
}
