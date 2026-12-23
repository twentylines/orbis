import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { matchRoutes, useBlocker, type Blocker } from 'react-router';
import { confirmDiscard } from './confirmation';
import { prefersReducedMotion } from './motion-setting';

// The router folds case and decodes, so it also decides here which page an address opens.
const pages = [
  { path: '/apps/create', id: 'create' },
  { path: '/apps', id: 'library' },
];
const pageAt = (pathname: string) => matchRoutes(pages, { pathname })?.[0]?.route.id;
const clear = { opacity: 1, filter: 'blur(0px)' };
const soft = { opacity: 0, filter: 'blur(6px)' };
const enabled = () => !prefersReducedMotion() && document.documentElement.dataset.orbisEffects !== 'low';

// The router allows one blocker, so the page hands its question to the one that also animates.
type LeaveQuestion = () => string | false | null;
let leaveQuestion: LeaveQuestion | null = null;

/** Ask before the draft is left: a question, false to stay without asking, or null to go. */
export function useLeaveQuestion(question: LeaveQuestion) {
  const latest = useRef(question);
  latest.current = question;
  useLayoutEffect(() => {
    const ask = () => latest.current();
    leaveQuestion = ask;
    return () => {
      if (leaveQuestion === ask) leaveQuestion = null;
    };
  }, []);
}

// Keep the glass and Apps heading in place. Only one page owns the content
// pane at a time, including while the router loads the destination.
export function useCustomAppMotion(section: string, surface: RefObject<HTMLElement | null>) {
  const page = pageAt(section);
  const previous = useRef(page);
  const running = useRef<Animation[]>([]);
  const asking = useRef<Blocker | null>(null);
  const [approved, setApproved] = useState(false);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    const from = pageAt(currentLocation.pathname);
    const to = pageAt(nextLocation.pathname);
    if (from === to) return false;
    if (from === 'create' && leaveQuestion && leaveQuestion() !== null) return true;
    return (from === 'create' || (from === 'library' && to === 'create')) && enabled();
  });

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = page;
    if (blocker.state === 'unblocked') setApproved(false);
    const leaving = blocker.state === 'blocked';
    if (leaving && !approved && page === 'create') {
      const question = leaveQuestion?.() ?? null;
      if (question === false) return blocker.reset();
      if (question !== null) {
        const asked = asking.current !== null;
        asking.current = blocker;
        if (asked) return;
        void confirmDiscard(question).then((accepted) => {
          const waiting = asking.current;
          asking.current = null;
          if (waiting?.state !== 'blocked') return;
          if (!accepted) return waiting.reset();
          setApproved(true);
        });
        return;
      }
    }
    if (!leaving && before === page) return;
    const opening = page === 'create' || (before === 'create' && page === 'library');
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
  }, [blocker, page, surface, approved]);

  useLayoutEffect(
    () => () => {
      asking.current = null;
      const animations = running.current;
      running.current = [];
      for (const animation of animations) animation.cancel();
    },
    [],
  );
  return blocker.state !== 'unblocked';
}
