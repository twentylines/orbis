import { useLayoutEffect, useRef } from 'react';
import { prefersReducedMotion } from './motion-setting';
import { dockMotionDuration, sectionMotionEasing } from './section-motion-geometry';

const tileSelector = [
  '.workspace-heading',
  '.workspace-widget',
  '.workspace-apps > .workspace-section-heading',
  '.workspace-app-entry',
  '.workspace-apps .workspace-message',
  '.workspace-editor',
  '.workspace-all-hidden',
  '.cluster-home > *',
].join(', ');
const openingSelector = '.workspace-heading, .workspace-widget, .workspace-all-hidden, .cluster-home > *';

export function useHomeMotion(key: string, active: boolean, startupStyle: boolean, direction: number) {
  const entrance = useRef({ key, direction });
  if (entrance.current.key !== key) entrance.current = { key, direction };
  const entryDirection = entrance.current.direction;
  useLayoutEffect(() => {
    if (!active || prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low') return;
    const root = document.querySelector('#desktop-content');
    if (!root) return;
    const entered = new WeakSet<HTMLElement>();
    const animations = new Set<Animation>();
    const opening = startupStyle || Boolean(document.querySelector('[data-initial-startup]'));
    let openingStart: number | null = null;
    let frame = 0;
    const animate = () => {
      if (document.querySelector('[data-initial-startup]:not([data-revealing])')) return;
      const view = root.querySelector<HTMLElement>('.desktop-view-home');
      if (!view) return;
      view.dataset.homeEntry = key;
      const tiles = [...view.querySelectorAll<HTMLElement>(openingSelector)].filter((tile) => {
        const parent = tile.parentElement?.closest(openingSelector);
        return !entered.has(tile) && (!parent || !view.contains(parent));
      });
      if (opening) {
        for (const entry of view.querySelectorAll<HTMLElement>('.workspace-app-entry')) {
          if (!entered.has(entry)) tiles.push(entry);
        }
      }
      if (!tiles.length) return;
      const distance = opening ? Math.min(110, innerWidth * 0.13) : Math.min(40, innerWidth * 0.055) * entryDirection;
      const now = document.timeline?.currentTime;
      if (opening && openingStart === null && typeof now === 'number') openingStart = now;
      const start = opening ? openingStart : now;
      const viewBounds = opening ? view.getBoundingClientRect() : null;
      const positions = tiles.map((tile) => {
        const bounds = viewBounds ? tile.getBoundingClientRect() : null;
        const app = tile.classList.contains('workspace-app-entry');
        return {
          tile,
          app,
          delay:
            bounds && viewBounds
              ? (app ? 95 : 0) +
                Math.min(
                  140,
                  Math.max(0, (bounds.left - viewBounds.left) / Math.max(1, viewBounds.width)) * 105 +
                    Math.max(0, (bounds.top - viewBounds.top) / Math.max(1, innerHeight)) * 50,
                )
              : 0,
        };
      });
      for (const { tile, app, delay } of positions) {
        entered.add(tile);
        if (typeof tile.animate !== 'function') continue;
        // Opacity on a widget ancestor clips its children's backdrop sampling
        // until the animation ends. Keep the glass at full opacity while moving.
        const fade = app || tile.classList.contains('workspace-heading');
        const animation = tile.animate(
          opening
            ? [
                {
                  ...(fade ? { opacity: 0 } : {}),
                  transform: `perspective(1100px) translate3d(${app ? distance * 0.55 : distance}px, 12px, -32px) rotateY(-6deg)`,
                },
                { ...(fade ? { opacity: 1 } : {}), transform: 'perspective(1100px) translate3d(0, 0, 0) rotateY(0deg)' },
              ]
            : [{ transform: `translateX(${distance}px)` }, { transform: 'none' }],
          {
            duration: opening ? (app ? 780 : 920) : dockMotionDuration,
            delay,
            easing: opening ? 'cubic-bezier(.18, .72, .24, 1)' : sectionMotionEasing,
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
          [...record.addedNodes].some((node) => node instanceof Element && (node.matches(tileSelector) || node.querySelector(tileSelector))),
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
      for (const animation of animations) animation.cancel();
      const view = root.querySelector<HTMLElement>('.desktop-view-home');
      if (view?.dataset.homeEntry === key) delete view.dataset.homeEntry;
    };
  }, [active, entryDirection, key, startupStyle]);
}
