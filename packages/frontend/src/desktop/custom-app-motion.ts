import { useLayoutEffect, useRef, type RefObject } from 'react';
import { useBlocker } from 'react-router';
import { prefersReducedMotion } from './motion-setting';

const create = /^\/apps\/create\/?$/;
const library = /^\/apps\/?$/;
const clear = { opacity: 1, filter: 'blur(0px)' };
const soft = { opacity: 0, filter: 'blur(6px)' };
const enabled = () => !prefersReducedMotion() && document.documentElement.dataset.orbisEffects !== 'low';

// Keep the glass and Apps heading in place. Only one page owns the content
// pane at a time, including while the router loads the destination.
export function useCustomAppMotion(section: string, surface: RefObject<HTMLElement | null>) {
  const previous = useRef(section);
  const running = useRef<Animation[]>([]);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    const from = currentLocation.pathname;
    const to = nextLocation.pathname;
    return from !== to && (create.test(from) || (library.test(from) && create.test(to))) && enabled();
  });

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = section;
    const leaving = blocker.state === 'blocked';
    if (!leaving && before === section) return;
    const opening = create.test(section) || (create.test(before) && library.test(section));
    const parts = surface.current?.querySelectorAll<HTMLElement>('.desktop-window-content, .desktop-page-toolbar');
    const cancel = () => {
      for (const animation of running.current) animation.cancel();
      running.current = [];
    };
    if (!parts?.length || !parts[0]?.animate || !enabled() || (!opening && !leaving)) {
      cancel();
      if (leaving) blocker.proceed();
      return;
    }

    // If Back interrupts the entrance, leave from the current frame.
    const start = leaving && running.current.length ? getComputedStyle(parts[0]) : null;
    const from = start ? { opacity: start.opacity, filter: start.filter } : leaving ? clear : soft;
    cancel();
    const animations = Array.from(parts, (part) => {
      const animation = part.animate([from, leaving ? soft : clear], {
        duration: leaving ? 145 : 235,
        easing: leaving ? 'cubic-bezier(.4, 0, .8, .65)' : 'cubic-bezier(.18, .68, .24, 1)',
        fill: 'both',
      });
      animation.id = leaving ? 'orbis-create-exit' : 'orbis-create-enter';
      return animation;
    });
    running.current = animations;
    const finish = () => {
      if (running.current !== animations) return;
      if (leaving) blocker.proceed();
      else cancel();
    };
    void Promise.all(animations.map((animation) => animation.finished)).then(finish, finish);
  }, [blocker, section, surface]);

  useLayoutEffect(
    () => () => {
      const animations = running.current;
      running.current = [];
      for (const animation of animations) animation.cancel();
    },
    [],
  );
  return blocker.state !== 'unblocked';
}
