import { useEffect, useLayoutEffect, useRef } from 'react';
import { globe } from '@/components/startup/globe';

/** The mark of the update becomes the ball that the next page loads in. */
export function GlobePassage({ departing }: { departing: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const ball = globe();
    return () => {
      if (!ball?.canvas.isConnected) ball?.stop();
    };
  }, []);
  useLayoutEffect(() => {
    const element = host.current;
    const mark = element?.closest('.recovery-scene')?.querySelector('.recovery-scene-content > .orbis-logo')?.getBoundingClientRect();
    const ball = departing && element && mark?.width ? globe() : null;
    if (!ball || !element || !mark) return;
    ball.place(element);
    ball.grow({ x: mark.x + mark.width / 2, y: mark.y + mark.height / 2, r: (mark.width * 28) / 64 });
    const scene = element.closest<HTMLElement>('.recovery-scene');
    if (scene) scene.dataset.rising = '';
    return () => {
      delete scene?.dataset.rising;
    };
  }, [departing]);
  return <div ref={host} className="globe-passage" />;
}
