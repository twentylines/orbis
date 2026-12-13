import { useLayoutEffect, useRef } from 'react';
import { prefersReducedMotion } from './motion-setting';
import { dockMotionDuration, sectionMotionEasing } from './section-motion-geometry';

const surfaceSelector = '.workspace-heading, .workspace-widget, .workspace-all-hidden, .cluster-home > *';
const appTileSelector = '.workspace-app-entry';
const startupSelector = '[data-initial-startup]';
const startupTiles = new WeakMap<Element, WeakSet<HTMLElement>>();

export function useHomeMotion(key: string, active: boolean, startupStyle: boolean, direction: number) {
  const entrance = useRef({ key, direction });
  const startupKey = useRef<string | undefined>(undefined);
  if (entrance.current.key !== key) entrance.current = { key, direction };
  const entryDirection = entrance.current.direction;
  useLayoutEffect(() => {
    const startupCover = document.querySelector(startupSelector);
    if (!active) {
      if (!startupCover && startupKey.current !== key) startupKey.current = undefined;
      return;
    }
    if (prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low' || (!startupCover && startupKey.current === key)) return;
    const root = document.querySelector('#desktop-content');
    if (!root) return;
    const entered = (startupCover && startupTiles.get(startupCover)) || new WeakSet<HTMLElement>();
    if (startupCover) {
      startupTiles.set(startupCover, entered);
      startupKey.current = key;
    }
    const animations = new Set<Animation>();
    const opening = startupStyle || Boolean(startupCover);
    const observedSelector = startupCover ? `${surfaceSelector}, ${appTileSelector}` : surfaceSelector;
    let frame = 0;
    const animate = () => {
      const cover = document.querySelector(startupSelector);
      if (cover !== startupCover) {
        observer.disconnect();
        return;
      }
      if (cover && !cover.hasAttribute('data-revealing')) return;
      const fromWorkspace = cover?.getAttribute('data-session-state') === 'loading';
      const view = root.querySelector<HTMLElement>('.desktop-view-home');
      if (!view) return;
      view.dataset.homeEntry = key;
      const tiles = [...view.querySelectorAll<HTMLElement>(observedSelector)].filter((tile) => {
        if (tile.matches(appTileSelector)) return !entered.has(tile);
        const parent = tile.parentElement?.closest(surfaceSelector);
        return !entered.has(tile) && (!parent || !view.contains(parent));
      });
      if (!tiles.length) return;
      const distance = opening ? Math.min(110, innerWidth * 0.13) : Math.min(40, innerWidth * 0.055) * entryDirection;
      // Give each newly mounted batch a full entrance, even after the first tiles have settled.
      const start = document.timeline?.currentTime;
      const viewBounds = opening ? view.getBoundingClientRect() : null;
      const positions = tiles.flatMap((tile) => {
        const appTile = tile.matches(appTileSelector);
        const bounds = viewBounds ? tile.getBoundingClientRect() : null;
        if (
          appTile &&
          bounds &&
          (bounds.width === 0 ||
            bounds.height === 0 ||
            bounds.bottom <= 0 ||
            bounds.top >= innerHeight ||
            bounds.right <= 0 ||
            bounds.left >= innerWidth)
        ) {
          return [];
        }
        const delay =
          bounds && viewBounds
            ? (appTile ? 95 : 0) +
              Math.min(
                140,
                Math.max(0, (bounds.left - viewBounds.left) / Math.max(1, viewBounds.width)) * 105 +
                  Math.max(0, (bounds.top - viewBounds.top) / Math.max(1, innerHeight)) * 50,
              )
            : 0;
        return [{ tile, appTile, delay }];
      });
      for (const { tile, appTile, delay } of positions) {
        entered.add(tile);
        if (typeof tile.animate !== 'function') continue;
        // Keep the glass surface fully painted while its labels and tiles enter.
        const fade = appTile || tile.matches('.workspace-heading');
        const animation = tile.animate(
          fromWorkspace
            ? [
                { ...(fade ? { opacity: 0 } : {}), transform: `translateY(${appTile ? 6 : 18}px)` },
                { ...(fade ? { opacity: 1 } : {}), transform: 'none' },
              ]
            : opening
              ? [
                  {
                    ...(fade ? { opacity: 0 } : {}),
                    transform: `perspective(1100px) translate3d(${appTile ? distance * 0.55 : distance}px, 12px, -32px) rotateY(-6deg)`,
                  },
                  { ...(fade ? { opacity: 1 } : {}), transform: 'perspective(1100px) translate3d(0, 0, 0) rotateY(0deg)' },
                ]
              : [{ transform: `translateX(${distance}px)` }, { transform: 'none' }],
          {
            duration: fromWorkspace ? (appTile ? 360 : 480) : opening ? (appTile ? 580 : 760) : dockMotionDuration,
            delay: fromWorkspace ? 65 + delay * 0.5 : delay,
            easing: opening ? 'cubic-bezier(.2, .7, .2, 1)' : sectionMotionEasing,
            fill: 'backwards',
          },
        );
        animation.id = 'orbis-home-tile';
        if (typeof start === 'number') animation.startTime = start;
        animations.add(animation);
        void animation.finished.then(
          () => {
            animations.delete(animation);
            animation.cancel();
          },
          () => animations.delete(animation),
        );
      }
    };
    const observer = new MutationObserver((records) => {
      if (
        !records.some((record) =>
          [...record.addedNodes].some((node) => node instanceof Element && (node.matches(observedSelector) || node.querySelector(observedSelector))),
        )
      )
        return;
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          animate();
        });
    });
    observer.observe(root, { childList: true, subtree: true });
    animate();
    window.addEventListener('orbis-startup-reveal', animate);
    return () => {
      window.removeEventListener('orbis-startup-reveal', animate);
      observer.disconnect();
      cancelAnimationFrame(frame);
      // A revealing cover can outlive this effect. Let its bounded entrance finish.
      if (!startupCover || prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low')
        for (const animation of animations) animation.cancel();
      const view = root.querySelector<HTMLElement>('.desktop-view-home');
      if (view?.dataset.homeEntry === key) delete view.dataset.homeEntry;
    };
  }, [active, entryDirection, key, startupStyle]);
}
