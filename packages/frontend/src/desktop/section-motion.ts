import { prefersReducedMotion } from '@/desktop/motion-setting';
import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router';
import { desktopNavigation } from './navigation';
import { useHomeMotion } from './home-motion';
import { sectionDirection, sectionMotionTiming, sectionTravel, sectionTravelEasing } from './section-motion-geometry';
import './section-motion.css';

const sectionIndex = (path: string) => desktopNavigation.findIndex((section) => path === section.path || path.startsWith(`${section.path}/`));
const historyIndex = () => (typeof window.history.state?.idx === 'number' ? (window.history.state.idx as number) : undefined);

export function useSectionMotion(ready = true) {
  const location = useLocation();
  const action = useNavigationType();
  const previous = useRef({ path: location.pathname, key: location.key, index: historyIndex() });
  const stop = useRef<(() => void) | null>(null);
  useHomeMotion(
    location.key,
    ready && location.pathname === '/dashboard',
    location.state?.workspaceEntrance === true,
    sectionDirection(sectionIndex(previous.current.path), sectionIndex(location.pathname), action, previous.current.index, historyIndex()),
  );

  useLayoutEffect(() => {
    if (!ready || previous.current.key === location.key) return;
    const before = previous.current;
    const next = { path: location.pathname, key: location.key, index: historyIndex() };
    previous.current = next;
    if (sectionIndex(before.path) === sectionIndex(next.path)) return;
    stop.current?.();
    const view = document.querySelector<HTMLElement>('#desktop-content > .desktop-route-page');
    if (!view || prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low' || !view.animate) return;
    const heading = view.querySelector<HTMLElement>('.desktop-page-heading');
    const content = view.querySelector<HTMLElement>('.desktop-window-content');
    if (!heading || !content) return;

    // The header and body enter on one clock. Leave the wallpaper, blur and system bar in viewport coordinates.
    const direction = sectionDirection(sectionIndex(before.path), sectionIndex(next.path), action, before.index, next.index);
    view.dataset.sectionPhase = 'card';
    const frames = sectionTravel(direction, innerWidth);
    const animations = [heading, content].map((part) => {
      const animation = part.animate(frames, { duration: sectionMotionTiming.travel, easing: sectionTravelEasing, fill: 'backwards' });
      animation.id = 'orbis-section-travel';
      return animation;
    });
    // The material is already in its final state. Network requests never pause navigation.
    const finish = () => {
      if (stop.current !== cancel) return;
      view.dataset.sectionPhase = 'ready';
      stop.current = null;
    };
    const cancel = () => {
      finish();
      for (const animation of animations) animation.cancel();
      delete view.dataset.sectionPhase;
    };
    stop.current = cancel;
    void Promise.all(animations.map((animation) => animation.finished)).then(finish, finish);
  }, [action, location.key, location.pathname, ready]);

  useLayoutEffect(() => () => stop.current?.(), []);
}
