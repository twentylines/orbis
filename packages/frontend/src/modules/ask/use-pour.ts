import { useLayoutEffect, useRef, type RefObject } from 'react';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { Spring } from '@/desktop/spring';

const bounce = (() => {
  const spring = new Spring(0, 390, 24);
  spring.target = 1;
  const steps = [0];
  for (let index = 0; index < 30; index++) {
    spring.step(0.016);
    steps.push(Number(spring.value.toFixed(4)));
  }
  steps[steps.length - 1] = 1;
  return `linear(${steps.join(',')})`;
})();

/** Opens out of its button and closes back into it. A second press turns it round from where it is. */
export function usePour(open: boolean, body: RefObject<HTMLElement | null>, button: RefObject<HTMLButtonElement | null>, onGone: () => void) {
  const running = useRef<Animation[]>([]);
  const gone = useRef(onGone);
  gone.current = onGone;
  const before = useRef(false);
  useLayoutEffect(() => {
    const pour = body.current;
    const from = button.current?.getBoundingClientRect();
    if (!pour || !from || before.current === open) return;
    before.current = open;
    if (prefersReducedMotion() || !pour.animate) {
      if (!open) gone.current();
      return;
    }
    const box = pour.parentElement?.getBoundingClientRect() ?? pour.getBoundingClientRect();
    const left = Math.max(0, from.left - box.left);
    const right = Math.max(0, box.right - from.right);
    const rest = Math.max(0, box.height - from.height);
    const isAbove = from.top >= box.bottom;
    const small = isAbove ? `inset(${rest}px ${right}px 0px ${left}px round 13px)` : `inset(0px ${right}px ${rest}px ${left}px round 13px)`;
    const away = isAbove ? '0 10px' : '0 -10px';
    const full = 'inset(0px 0px 0px 0px round 18px)';
    const midway = running.current.some(({ playState }) => playState === 'running');
    const style = getComputedStyle(pour);
    const start = {
      clipPath: midway ? style.clipPath : open ? small : full,
      opacity: midway ? style.opacity : open ? 0 : 1,
      translate: midway && style.translate !== 'none' ? style.translate : open ? away : '0 0',
    };
    for (const animation of running.current) animation.cancel();
    if (open) {
      pour.style.transformOrigin = `${left + from.width / 2}px ${isAbove ? '100%' : '0'}`;
      running.current = [
        pour.animate([start, { opacity: 1, offset: 0.3 }, { clipPath: full, opacity: 1, translate: '0 0' }], {
          duration: 230,
          easing: 'cubic-bezier(.16,1,.3,1)',
        }),
        pour.animate([{ scale: midway ? '1 1' : '.93 .8' }, { scale: '1 1' }], { duration: 480, easing: bounce }),
      ];
      return;
    }
    const leave = pour.animate([start, { opacity: 0.9, offset: 0.45 }, { clipPath: small, opacity: 0, translate: away }], {
      duration: 170,
      easing: 'cubic-bezier(.3,0,.15,1)',
      fill: 'forwards',
    });
    running.current = [leave];
    leave.onfinish = () => gone.current();
  }, [open, body, button]);
}
