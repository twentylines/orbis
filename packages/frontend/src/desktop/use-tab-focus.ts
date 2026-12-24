import { useEffect } from 'react';
import { prefersReducedMotion } from './motion-setting';

const action =
  'button, a[href],[data-orbis-href], summary, [role=button], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=switch]';

// Browsers replay focusin on the same control when a tab regains focus.
// Mark just that event, leaving subsequent keyboard navigation untouched.
const restoredFocus = new WeakSet<Event>();
export const isRestoredFocus = (event: Event) => restoredFocus.has(event);

export function useTabFocus() {
  useEffect(() => {
    let previous: Element | null = null;
    const remember = () => {
      previous = document.activeElement;
    };
    const clear = () => {
      previous = null;
    };
    const check = (event: FocusEvent) => {
      if (previous && previous === event.target && !event.relatedTarget) restoredFocus.add(event);
      clear();
    };
    window.addEventListener('focus', remember);
    window.addEventListener('focusin', check, true);
    window.addEventListener('pointerdown', clear, true);
    window.addEventListener('keydown', clear, true);
    return () => {
      window.removeEventListener('focus', remember);
      window.removeEventListener('focusin', check, true);
      window.removeEventListener('pointerdown', clear, true);
      window.removeEventListener('keydown', clear, true);
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const ring = document.createElement('span');
    ring.className = 'orbis-tab-ring';
    ring.setAttribute('aria-hidden', 'true');
    ring.hidden = true;
    document.body.append(ring);
    let target: HTMLElement | null = null;
    let position = '';
    let frame = 0;
    let animation: Animation | undefined;

    const hide = () => {
      target?.removeAttribute('data-orbis-tab-ring');
      target = null;
      observer?.disconnect();
      animation?.cancel();
      ring.hidden = true;
    };
    const update = () => {
      frame = 0;
      const next = document.activeElement;
      if (
        !root.hasAttribute('data-orbis-tab-focus') ||
        !(next instanceof HTMLElement) ||
        !next.matches(action) ||
        next.closest('[popover], dialog[open]') ||
        prefersReducedMotion() ||
        matchMedia('(forced-colors: active)').matches ||
        !ring.animate
      ) {
        hide();
        return;
      }
      const bounds = next.getBoundingClientRect();
      if (!bounds.width || !bounds.height || bounds.right <= 0 || bounds.left >= innerWidth || bounds.bottom <= 0 || bounds.top >= innerHeight) {
        hide();
        return;
      }
      const changed = target !== next;
      const from = changed && target ? ring.getBoundingClientRect() : null;
      if (changed) {
        hide();
        target = next;
        observer?.observe(next);
      }
      const x = bounds.left - 4;
      const y = bounds.top - 4;
      const width = bounds.width + 8;
      const height = bounds.height + 8;
      const pose = `translate3d(${x}px, ${y}px, 0)`;
      const rectangle = `${pose}/${width}/${height}`;
      if (!changed && rectangle === position) return;
      position = rectangle;
      const style = getComputedStyle(next);
      ring.style.transform = pose;
      ring.style.width = `${width}px`;
      ring.style.height = `${height}px`;
      ring.style.borderRadius = style.borderRadius;
      ring.style.color = style.getPropertyValue('--desktop-focus').trim();
      ring.hidden = false;
      next.setAttribute('data-orbis-tab-ring', '');
      if (!changed) {
        animation?.cancel();
        return;
      }
      const dx = from ? from.x - x : 0;
      const dy = from ? from.y - y : 0;
      const nearby = from && Math.hypot(dx, dy) < 420 ? from : null;
      animation = ring.animate(
        [
          nearby
            ? { transform: `translate3d(${nearby.x}px, ${nearby.y}px, 0)`, width: `${nearby.width}px`, height: `${nearby.height}px` }
            : { transform: `${pose} scale(0.94)`, opacity: 0.6 },
          { transform: `translate3d(${x - dx * (nearby ? 0.035 : 0)}px, ${y - dy * (nearby ? 0.035 : 0)}px, 0) scale(1.035)`, offset: 0.78 },
          { transform: pose, width: `${width}px`, height: `${height}px` },
        ],
        { duration: nearby ? 240 : 160, easing: 'cubic-bezier(0.2, 0.75, 0.3, 1)' },
      );
    };
    const schedule = () => {
      if (!frame && root.hasAttribute('data-orbis-tab-focus')) frame = requestAnimationFrame(update);
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : undefined;
    const clear = () => {
      root.removeAttribute('data-orbis-tab-focus');
      hide();
    };
    const onKey = (event: KeyboardEvent) => {
      if (!event.isTrusted) return;
      if (event.key !== 'Tab' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) {
        clear();
        return;
      }
      root.setAttribute('data-orbis-tab-focus', '');
      schedule();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', clear, true);
    window.addEventListener('blur', clear);
    window.addEventListener('focusin', schedule);
    window.addEventListener('focusout', schedule);
    window.addEventListener('scroll', schedule, { capture: true, passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      clear();
      cancelAnimationFrame(frame);
      ring.remove();
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', clear, true);
      window.removeEventListener('blur', clear);
      window.removeEventListener('focusin', schedule);
      window.removeEventListener('focusout', schedule);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, []);
}
