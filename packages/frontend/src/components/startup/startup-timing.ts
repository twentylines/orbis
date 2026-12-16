export const startupCycle = 1400;
export const setupLandingDuration = 1200;
export const workspaceLandingDuration = 1280;
export const setupPreparationMinimum = 1600;
export const setupCircleDuration = 1700;

function waitForMotion(readAnimations: () => Animation[], complete: () => void, stallMs: number) {
  let active = true;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    active = false;
    clearTimeout(deadline);
  };
  const finish = () => {
    if (!active) return;
    stop();
    complete();
  };
  // A paused animation may never settle. Give moving layers the full run,
  // even when the browser plays them more slowly than the CSS duration.
  const watch = (animations: Animation[]) => {
    const positions = animations.map((animation) => animation.currentTime);
    deadline = setTimeout(() => {
      if (!active) return;
      const moving = animations.some(
        (animation, index) =>
          animation.playState === 'running' &&
          animation.currentTime !== positions[index] &&
          animation.effect?.getComputedTiming().endTime !== Number.POSITIVE_INFINITY,
      );
      if (moving) watch(animations);
      else finish();
    }, stallMs);
  };
  const cancelled = new Set<Animation>();
  const wait = () => {
    if (!active) return;
    const animations = readAnimations().filter(
      (animation) => !cancelled.has(animation) && animation.playState !== 'finished' && animation.playState !== 'idle',
    );
    if (!animations.length) return finish();
    clearTimeout(deadline);
    watch(animations);
    void Promise.allSettled(animations.map((animation) => animation.finished)).then((results) => {
      if (!active) return;
      if (results.every((result) => result.status === 'fulfilled')) return finish();
      // A cancelled animation may still be returned until the next style update.
      animations.forEach((animation, index) => {
        if (results[index]?.status === 'rejected') cancelled.add(animation);
      });
      wait();
    });
  };
  wait();
  return stop;
}
export function waitForStartupFormation(surface: HTMLElement | null, complete: () => void, stallMs = 1600) {
  return waitForMotion(
    () => {
      const clusters = surface?.querySelectorAll?.('.orbis-startup-mark .orbis-logo-dot-layer, .orbis-startup-mark .orbis-logo-dot-group') ?? [];
      return Array.from(clusters).flatMap((cluster) => cluster.getAnimations?.() ?? []);
    },
    complete,
    stallMs,
  );
}

export function waitForSignInDot(surface: HTMLElement | null, complete: () => void, stallMs = 600) {
  return waitForMotion(
    () =>
      (surface?.querySelector('.orbis-session-galaxy')?.getAnimations?.() ?? []).filter(
        (animation) => 'animationName' in animation && animation.animationName === 'orbis-sign-in-dot',
      ),
    complete,
    stallMs,
  );
}

export function startupPhaseDelay(phase: 'circle' | 'finishing' | 'revealing', landing: boolean, reduced: boolean, resetHandoff = false) {
  if (reduced) return 0;
  // Once setup is ready, fade out the reset message and hold black for one second.
  if (resetHandoff && phase === 'finishing') return 1220;
  return phase === 'circle' ? setupCircleDuration : phase === 'finishing' ? 200 : landing ? setupLandingDuration : 420;
}

export function startupCycleRemaining(elapsed: number) {
  const time = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
  return Math.max(0, Math.ceil(Math.max(1, time) / startupCycle) * startupCycle - time);
}
