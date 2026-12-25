import { useLayoutEffect, useRef, type RefObject } from 'react';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import type { SettingsSection } from '../helpers/settings-catalogue';

export type SettingsView = 'index' | SettingsSection;

const timing = { duration: 340, easing: 'cubic-bezier(.32, .72, 0, 1)' } as const;
const drift = 0.3;
const dimmed = 0.45;
const px = (value: number) => `${value.toFixed(2)}px`;

// The card is glass, so the page underneath is trimmed along the leading edge
// of the page above it instead of showing through.
export function settingsPushKeyframes(width: number, gutter: number, forward: boolean) {
  const distance = width + gutter * 2;
  const trim = (right: number) => `inset(-9999px ${px(right)} -9999px ${px(-gutter)})`;
  const covered = { transform: `translate3d(${px(-drift * distance)}, 0, 0)`, clipPath: trim((1 - drift) * distance - gutter), opacity: dimmed };
  const clear = { transform: 'translate3d(0, 0, 0)', clipPath: trim(-gutter), opacity: 1 };
  const outside = { transform: `translate3d(${px(distance)}, 0, 0)` };
  const inside = { transform: 'translate3d(0, 0, 0)' };
  return forward ? { index: [clear, covered], category: [outside, inside] } : { index: [covered, clear], category: [inside, outside] };
}

function push(layout: HTMLElement, scroller: Element, forward: boolean, offset: number) {
  const index = layout.querySelector<HTMLElement>('.settings-index');
  const category = layout.querySelector<HTMLElement>('.settings-content');
  if (!index || !category || typeof layout.animate !== 'function') return () => undefined;
  const leaving = forward ? index : category;
  const gutter = Math.max(0, layout.getBoundingClientRect().left - scroller.getBoundingClientRect().left);
  const frames = settingsPushKeyframes(layout.clientWidth, gutter, forward);
  layout.style.minHeight = `${scroller.clientHeight}px`;
  leaving.dataset.settingsLeaving = '';
  leaving.inert = true;
  leaving.style.top = `${offset}px`;
  const title = layout.closest('.desktop-route-page')?.querySelector<HTMLElement>(forward ? '.settings-mobile-heading' : '.desktop-page-label');
  const motions = [index.animate(frames.index, { ...timing, fill: 'both' }), category.animate(frames.category, { ...timing, fill: 'both' })];
  if (title)
    motions.push(
      title.animate(
        [
          { opacity: 0, transform: `translate3d(${forward ? 36 : -36}px, 0, 0)` },
          { opacity: 1, transform: 'none' },
        ],
        timing,
      ),
    );
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    layout.style.minHeight = '';
    delete leaving.dataset.settingsLeaving;
    leaving.inert = false;
    leaving.style.top = '';
    for (const motion of motions) motion.cancel();
  };
  void motions[0]?.finished.then(finish, finish);
  return finish;
}

export function useSettingsPush(root: RefObject<HTMLDivElement | null>, view: SettingsView | null, targeted: boolean) {
  const previous = useRef(view);
  const scroll = useRef(0);
  const indexScroll = useRef(0);
  const returning = useRef<SettingsSection | null>(null);
  const gestured = useRef(false);
  const stop = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    // Safari has already slid the page when its own swipe goes back.
    const note = (event: PopStateEvent) => {
      gestured.current = (event as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition === true;
    };
    window.addEventListener('popstate', note, true);
    return () => {
      window.removeEventListener('popstate', note, true);
      stop.current();
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a change of page moves; the target flag is read when it does.
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = view;
    const layout = root.current?.querySelector<HTMLElement>('.settings-layout');
    const scroller = root.current?.closest('.desktop-window-content');
    if (!layout || !scroller || !view) return;
    if (before && before !== view) {
      stop.current();
      const from = scroll.current;
      const forward = view !== 'index';
      if (!forward) scroller.scrollTop = indexScroll.current;
      else if (!targeted) scroller.scrollTop = 0;
      const animated = !gestured.current && (before === 'index' || view === 'index') && !prefersReducedMotion();
      if (animated && document.documentElement.dataset.orbisEffects !== 'low')
        stop.current = push(layout, scroller, forward, scroller.scrollTop - from);
      if (before === 'index' && !targeted)
        layout.querySelector<HTMLElement>('.settings-category-panel:not([hidden])')?.focus({ preventScroll: true });
      if (!forward)
        layout
          .querySelector<HTMLElement>(`:is([data-settings-section="${returning.current}"], button[data-module="${returning.current}"])`)
          ?.focus({ preventScroll: true });
    }
    gestured.current = false;
    if (view !== 'index') returning.current = view;
    scroll.current = scroller.scrollTop;
    const remember = () => {
      scroll.current = scroller.scrollTop;
      if (view === 'index') indexScroll.current = scroller.scrollTop;
    };
    scroller.addEventListener('scroll', remember, { passive: true });
    return () => scroller.removeEventListener('scroll', remember);
  }, [root, view]);
}
