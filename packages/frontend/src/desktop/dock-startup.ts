import { useLayoutEffect, type RefObject } from 'react';
import { landsInStars } from '@/components/startup/star-landing';
import { prefersReducedMotion } from './motion-setting';

export function replayStartupChrome(root: HTMLElement, reduced: boolean) {
  if (reduced) return;
  for (const [selector, name] of [
    ['.desktop-system-bar', 'orbis-chrome-enter'],
    ['.desktop-dock', 'orbis-dock-enter'],
  ] as const) {
    const element = root.querySelector<HTMLElement>(selector);
    if (!element || typeof element.getAnimations !== 'function') continue;
    for (const animation of element.getAnimations({ subtree: name === 'orbis-chrome-enter' })) {
      if (!('animationName' in animation) || animation.animationName !== name) continue;
      animation.currentTime = 0;
      animation.play();
    }
  }
}

export function useDockStartupReveal(root: RefObject<HTMLElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    if (!enabled) return;
    const reveal = () => {
      if (root.current && !landsInStars())
        replayStartupChrome(root.current, prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low');
    };
    window.addEventListener('orbis-startup-reveal', reveal);
    return () => window.removeEventListener('orbis-startup-reveal', reveal);
  }, [enabled, root]);
}
