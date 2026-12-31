import { useLayoutEffect, useRef } from 'react';
import { landsInStars } from '@/components/startup/star-landing';
import { prefersReducedMotion } from './motion-setting';
import { sectionMotionTiming, sectionTravel, sectionTravelEasing } from './section-motion-geometry';

const surfaceSelector = '.workspace-heading, .workspace-widget, .workspace-all-hidden';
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
    if (!startupCover && !startupStyle) {
      // Move the retained workspace as one layer. A late widget update must
      // join the page where it is, never start another entrance of its own.
      const view = root.querySelector<HTMLElement>('.desktop-view-home');
      if (!view?.animate) return;
      const travel = view.animate(sectionTravel(entryDirection, innerWidth, true), {
        duration: sectionMotionTiming.travel,
        easing: sectionTravelEasing,
        fill: 'backwards',
      });
      travel.id = 'orbis-section-travel';
      return () => travel.cancel();
    }
    const entered = (startupCover && startupTiles.get(startupCover)) || new WeakSet<HTMLElement>();
    if (startupCover) {
      startupTiles.set(startupCover, entered);
      startupKey.current = key;
    }
    const animations = new Set<Animation>();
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
      const still = fromWorkspace && landsInStars();
      const view = root.querySelector<HTMLElement>('.desktop-view-home');
      if (!view) return;
      view.dataset.homeEntry = key;
      const tiles = [...view.querySelectorAll<HTMLElement>(observedSelector)].filter((tile) => {
        if (tile.matches(appTileSelector)) return !entered.has(tile);
        const parent = tile.parentElement?.closest(surfaceSelector);
        return !entered.has(tile) && (!parent || !view.contains(parent));
      });
      if (!tiles.length) return;
      const distance = Math.min(110, innerWidth * 0.13);
      // Give each newly mounted batch a full entrance, even after the first tiles have settled.
      const start = document.timeline?.currentTime;
      const viewBounds = view.getBoundingClientRect();
      const positions = tiles.flatMap((tile) => {
        const appTile = tile.matches(appTileSelector);
        const bounds = tile.getBoundingClientRect();
        if (
          appTile &&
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
          (appTile ? 95 : 0) +
          Math.min(
            140,
            Math.max(0, (bounds.left - viewBounds.left) / Math.max(1, viewBounds.width)) * 105 +
              Math.max(0, (bounds.top - viewBounds.top) / Math.max(1, innerHeight)) * 50,
          );
        // A transformed widget becomes the containing block for its fixed
        // wallpaper. Offset the same viewport image for exactly those frames.
        const glass: Keyframe = tile.matches('.workspace-widget')
          ? { '--widget-wallpaper-inset': `${-bounds.top}px auto auto ${-bounds.left}px` }
          : {};
        return [{ tile, appTile, delay, glass }];
      });
      for (const { tile, appTile, delay, glass } of positions) {
        entered.add(tile);
        // The stars bring the cards, which are in their places already.
        if (still || typeof tile.animate !== 'function') continue;
        // Opacity on a widget wrapper isolates its backdrop, hiding the wallpaper
        // from the glass until the animation finishes. Only fade non-glass elements.
        const fade = appTile || tile.matches('.workspace-heading');
        const animation = tile.animate(
          fromWorkspace
            ? [
                { ...glass, ...(fade ? { opacity: 0 } : {}), transform: `translateY(${appTile ? 6 : 18}px)` },
                { ...glass, ...(fade ? { opacity: 1 } : {}), transform: 'translateY(0px)' },
              ]
            : [
                {
                  ...glass,
                  ...(fade ? { opacity: 0 } : {}),
                  transform: `perspective(1100px) translate3d(${appTile ? distance * 0.55 : distance}px, 12px, -32px) rotateY(-6deg)`,
                },
                { ...glass, ...(fade ? { opacity: 1 } : {}), transform: 'perspective(1100px) translate3d(0, 0, 0) rotateY(0deg)' },
              ],
          {
            duration: fromWorkspace ? (appTile ? 360 : 480) : appTile ? 580 : 760,
            delay: fromWorkspace ? 65 + delay * 0.5 : delay,
            easing: 'cubic-bezier(.2, .7, .2, 1)',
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
