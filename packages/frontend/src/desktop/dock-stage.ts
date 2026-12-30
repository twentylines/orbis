import type { createDockTray } from './dock-tray';
import { prefersReducedMotion } from './motion-setting';
import { frameSeconds, mix, smooth, Spring } from './spring';

export type DockMotionState = {
  selected: number;
  collapsed: boolean;
  scrollTop: boolean;
  iconOnly: boolean;
  back: boolean;
  sections: number;
  open: boolean;
  /** A page shows its own controls instead of the navigation. */
  tools: boolean;
  /** The open page has something to do right on its tile. */
  action: boolean;
  /** That needs a yes, and the tile asks for it. */
  asks: boolean;
};
export type DockMotionOptions = { onHot: (index: number) => void; expand: () => void; onSections: (open: boolean) => void };
export type DockBox = { left: number; top: number; width: number; height: number; radius: number; opacity: number };
type DockTray = ReturnType<typeof createDockTray>;

export const dockPhone = 760;
export const dockAtRest: DockMotionState = {
  selected: -1,
  collapsed: false,
  scrollTop: false,
  iconOnly: false,
  back: false,
  sections: 0,
  open: false,
  tools: false,
  action: false,
  asks: false,
};

export const paintDock = (node: HTMLElement | undefined, box: DockBox | null) => {
  if (!node) return;
  node.hidden = !box;
  if (!box) return;
  node.style.width = `${box.width}px`;
  node.style.height = `${box.height}px`;
  node.style.borderRadius = `${box.radius}px`;
  node.style.opacity = String(box.opacity);
  node.style.transform = `translate3d(${box.left}px, ${box.top}px, 0)`;
};

// What both menu styles draw and listen to the same way.
export function createDockStage(dock: HTMLElement) {
  const find = <T extends Element>(selector: string) => dock.querySelector<T>(selector) as T;
  const main = find<HTMLElement>('.desktop-dock-main');
  const top = find<HTMLElement>('.desktop-dock-scroll-top');
  const back = find<HTMLElement>('.desktop-dock-back');
  const glass = [...dock.querySelectorAll<HTMLElement>('.desktop-dock-glass')];
  const topOut = new Spring(0, 260, 25);
  const backOut = new Spring(0, 260, 25);
  const listening = new AbortController();
  const { signal } = listening;
  let stop: () => void = () => undefined;

  return {
    find,
    main,
    glass,
    topOut,
    backOut,
    signal,
    scale: () => dock.getBoundingClientRect().width / dock.offsetWidth || 1,
    drawButtons(at: { top: number; topLeft: number; backLeft: number; size: number; radius: number }) {
      for (const [button, veil, left, out] of [
        [top, glass[1], at.topLeft, topOut],
        [back, glass[3], at.backLeft, backOut],
      ] as const) {
        const split = smooth(0.35, 1, out.value);
        const scale = mix(0.7, 1, split);
        const trim = (at.size * (1 - scale)) / 2;
        const size = at.size * scale;
        paintDock(
          veil,
          split > 0.01 ? { left: left + trim, top: at.top + trim, width: size, height: size, radius: at.radius * scale, opacity: split } : null,
        );
        button.style.width = `${at.size}px`;
        button.style.height = `${at.size}px`;
        button.style.borderRadius = `${at.radius}px`;
        button.style.opacity = String(split);
        button.style.transform = `translate3d(${left}px, ${at.top}px, 0) scale(${scale})`;
      }
    },
    drawTray(apps: DockTray, box: DockBox, inset: number, tile: number, pitch: number) {
      paintDock(glass[2], box.opacity > 0.01 ? box : null);
      apps.draw(box, inset, tile, pitch);
    },
    // Runs only while something still moves.
    animate(springs: readonly Spring[], apps: DockTray, draw: () => void) {
      let frame = 0;
      let last = 0;
      const tick = (now: number) => {
        const seconds = frameSeconds(now, last);
        last = now;
        const still = prefersReducedMotion();
        let busy = apps.step(seconds, still);
        for (const spring of springs) busy = spring.step(seconds, still) || busy;
        draw();
        frame = busy ? requestAnimationFrame(tick) : 0;
      };
      stop = () => cancelAnimationFrame(frame);
      return () => {
        if (frame || signal.aborted) return;
        last = performance.now();
        frame = requestAnimationFrame(tick);
      };
    },
    hover(items: readonly { node: HTMLElement; pop: Spring }[], apps: DockTray, wake: () => void, can: { pop: () => boolean; lift: () => boolean }) {
      const hover = (event: PointerEvent) => {
        if (event.pointerType !== 'mouse' || !(event.target instanceof Element)) return;
        const over = event.type === 'pointerover';
        const link = event.target.closest('.desktop-dock-item');
        const app = event.target.closest<HTMLElement>('.app-tray-item');
        if ((link ?? app)?.contains(event.relatedTarget instanceof Node ? event.relatedTarget : null)) return;
        const item = items.find(({ node }) => node === link);
        if (item && can.pop()) item.pop.target = over ? 1.08 : 1;
        if (app) apps.hover(app, over && can.lift());
        wake();
      };
      dock.addEventListener('pointerover', hover, { signal });
      dock.addEventListener('pointerout', hover, { signal });
      main.addEventListener('dragstart', (event) => event.preventDefault(), { signal });
    },
    watch(labels: readonly HTMLElement[], resized: () => void, trayChanged: () => void) {
      let frame = 0;
      const refresh = () => {
        frame ||= requestAnimationFrame(() => {
          frame = 0;
          resized();
        });
      };
      const sizes = new ResizeObserver(refresh);
      for (const node of [dock, ...labels]) sizes.observe(node);
      const changes = new MutationObserver(trayChanged);
      changes.observe(dock, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-flying'] });
      signal.addEventListener('abort', () => {
        cancelAnimationFrame(frame);
        sizes.disconnect();
        changes.disconnect();
      });
      return refresh;
    },
    // Either style can take over the same elements.
    clear() {
      stop();
      listening.abort();
      for (const node of dock.querySelectorAll<HTMLElement>('[style]:not(.app-tray-item *)')) node.removeAttribute('style');
    },
  };
}
