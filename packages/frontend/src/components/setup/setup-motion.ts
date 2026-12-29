import { prefersReducedMotion } from '@/desktop/motion-setting';

const spring = (damping: number, speed: number) => {
  const wave = speed * Math.sqrt(1 - damping * damping);
  const at = (t: number) => 1 - Math.exp(-damping * speed * t) * (Math.cos(wave * t) + ((damping * speed) / wave) * Math.sin(wave * t));
  return `linear(${Array.from({ length: 44 }, (_, step) => at(step / 44).toFixed(3)).join(',')},1)`;
};
export const bouncy = spring(0.66, 11);
export const gentle = spring(0.95, 8);

export const setupStill = () => prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low';

type Moment = (seconds: number | null) => Keyframe;
const path = (duration: number, frame: Moment) => {
  const steps = Math.round(duration / 20);
  return Array.from({ length: steps + 1 }, (_, step) => frame(step === steps ? null : ((step / steps) * duration) / 1000));
};

/** A tile that flies in from the right around one shared axis, like the tiles of a start screen. */
export function swoop(element: HTMLElement, delay = 0, far = 0) {
  const { x, y } = element.getBoundingClientRect();
  const axis = innerWidth * 0.36 - x;
  const from = innerWidth - x + 60 + far;
  const at = (left: number, near: number, turn: number) =>
    `perspective(1300px) translate3d(${left.toFixed(2)}px, 0, ${near.toFixed(2)}px) translateX(${-axis}px) rotateY(${turn.toFixed(3)}deg) translateX(${axis}px)`;
  const frame: Moment = (t) => ({
    transformOrigin: `${axis}px ${innerHeight * 0.46 - y}px`,
    transform:
      t === null
        ? at(0, 0, 0)
        : at(
            from * Math.exp(-4.7 * t) * (1 + 0.9 * t),
            230 * Math.exp(-4.2 * t),
            -74 * Math.exp(-4.3 * t) * (Math.cos(4.7 * t) + 0.55 * Math.sin(4.7 * t)),
          ),
  });
  return element.animate(path(1900, frame), { duration: 1900, delay, fill: 'backwards' });
}

/** Whatever lies on a tile arrives a little after it. */
export function trail(element: Element, delay = 0, far = 150) {
  const frame: Moment = (t) => ({
    translate: t === null ? '0 0' : `${(far * Math.exp(-4.6 * t) * (Math.cos(3.4 * t) + 0.7 * Math.sin(3.4 * t))).toFixed(2)}px 0`,
    opacity: t === null ? 1 : Math.min(1, t / 0.16),
  });
  return element.animate(path(1500, frame), { duration: 1500, delay, fill: 'backwards' });
}

export const shake = (element: Element, delay = 0) => {
  if (setupStill()) return;
  element.animate(
    [0, -7, 5, -2, 0].map((x) => ({ transform: `translateX(${x}px)` })),
    { duration: 320, delay },
  );
};

export function openSetup(root: HTMLElement) {
  if (setupStill()) return;
  const all = <T extends Element = HTMLElement>(selector: string) => [...root.querySelectorAll<T>(selector)];
  const animations: (Animation | undefined)[] = [
    root.querySelector('.setup-wall')?.animate(
      [
        { transform: 'scale(1.16)', opacity: 0 },
        { opacity: 1, offset: 0.35 },
        { transform: 'none', opacity: 1 },
      ],
      { duration: 1700, easing: 'cubic-bezier(.13, .74, .14, 1)' },
    ),
    ...all('.setup-mark').map((mark) => trail(mark, 60, 120)),
  ];
  all('.setup-card').forEach((card, index) => {
    animations.push(swoop(card, 90 + index * 85, index * 40));
    if (!card.hasAttribute('data-open'))
      animations.push(...[...card.querySelectorAll('.setup-sum > *')].map((part, n) => trail(part, 330 + index * 85 + n * 70, 110)));
  });
  all('.setup-card[data-open] [data-trail]').forEach((part) => {
    const line = Number(part.dataset.trail);
    animations.push(trail(part, 280 + line * 75, 190 + line * 45));
  });
  animations.push(...all('.setup-actions > *').map((button, index) => trail(button, 600 + index * 90, 180 + index * 40)));
  for (const animation of animations) if (animation) animation.playbackRate = 1.4;
}
