import { type RefObject, useLayoutEffect } from 'react';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { useThemed } from '@/modules/themes/theme-box';

const cards = '.setting-card, .integration, .cluster-settings-section';
const lines = '.setting-row, .setting-fold, .setting-quiet, .cluster-settings-line, .cluster-sync-form';
/** Rows follow the hand that asked for them. What a server answers on its own later must not move a page. */
const RECENT = 3000;

/** Lets the cards of a settings page spring open and closed when one of their settings shows more or less. */
export function useSpringCards(panel: RefObject<HTMLElement | null>) {
  const reduced = useReducedMotion();
  const themed = useThemed();
  useLayoutEffect(() => {
    const page = panel.current;
    if (!page?.animate || reduced || themed) return;
    const bounce = getComputedStyle(page).getPropertyValue('--orbis-bounce').trim() || 'ease-out';
    const heights = new Map<HTMLElement, number>();
    const moving = new Map<HTMLElement, Animation>();
    let used: { card: Element | null; at: number } = { card: null, at: 0 };
    const use = (event: Event) => {
      used = { card: (event.target as Element).closest?.(cards) ?? null, at: performance.now() };
    };
    const sizes = new ResizeObserver((entries) => {
      for (const { target } of entries) if (target instanceof HTMLElement && !moving.has(target)) heights.set(target, target.offsetHeight);
    });
    const watch = () => {
      for (const card of page.querySelectorAll<HTMLElement>(cards)) {
        if (heights.has(card)) continue;
        heights.set(card, card.offsetHeight);
        sizes.observe(card);
      }
      for (const card of heights.keys())
        if (!page.contains(card)) {
          heights.delete(card);
          sizes.unobserve(card);
        }
    };
    const move = (card: HTMLElement) => {
      const before = moving.get(card);
      const from = before ? card.getBoundingClientRect().height : heights.get(card);
      before?.cancel();
      moving.delete(card);
      const to = card.offsetHeight;
      heights.set(card, to);
      if (!from || !to || Math.abs(to - from) < 8) return;
      const far = to - from > 280;
      const less = to < from;
      const animation = card.animate(
        [
          { height: `${from}px`, overflow: 'clip' },
          { height: `${to}px`, overflow: 'clip' },
        ],
        { duration: less ? 420 : 600, easing: less ? 'cubic-bezier(0.3, 1.1, 0.4, 1)' : far ? 'cubic-bezier(0.25, 1.3, 0.5, 1)' : bounce },
      );
      moving.set(card, animation);
      animation.onfinish = () => {
        if (moving.get(card) === animation) moving.delete(card);
      };
    };
    const changes = new MutationObserver((records) => {
      watch();
      const card = used.card;
      if (!(card instanceof HTMLElement) || performance.now() - used.at > RECENT || !heights.has(card)) return;
      const own = records.filter(({ target }) => card.contains(target));
      if (!own.length) return;
      move(card);
      const arrived = own.flatMap(({ addedNodes, type, target }) =>
        type === 'attributes'
          ? target instanceof HTMLElement && !target.hidden && target.dataset.expanded !== 'false'
            ? [target]
            : []
          : [...addedNodes],
      );
      arrived
        .filter((node): node is HTMLElement => node instanceof HTMLElement && (node.matches(lines) || node.querySelector(lines) !== null))
        .forEach((node, index) => {
          node.animate(
            [
              { opacity: 0, transform: 'translateY(-12px) scale(0.97)' },
              { opacity: 1, transform: 'none' },
            ],
            { duration: 560, delay: Math.min(index, 5) * 45, easing: bounce, fill: 'backwards' },
          );
        });
    });
    watch();
    changes.observe(page, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-expanded'] });
    for (const event of ['click', 'keydown', 'focusin']) page.addEventListener(event, use, true);
    return () => {
      changes.disconnect();
      sizes.disconnect();
      for (const animation of moving.values()) animation.cancel();
      for (const event of ['click', 'keydown', 'focusin']) page.removeEventListener(event, use, true);
    };
  }, [panel, reduced, themed]);
}
