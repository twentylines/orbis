import { useEffect, useLayoutEffect, useRef } from 'react';
import { spiralArm } from '@/components/orbis-logo/orbis-logo';
import { starSky } from '@/components/startup/star-sky';

type Spot = { x: number; y: number; size: number };
const middle = 32;

/** Points that fill the mark, in its own 64 units. */
function markSpots(amount: number): Spot[] {
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', spiralArm);
  const length = path.getTotalLength();
  const line = Array.from({ length: 129 }, (_, index) => path.getPointAtLength((length * index) / 128));
  // Steps of the golden ratio fill the line and its width evenly.
  const even = (index: number, step: number) => (index * step) % 1;
  return Array.from({ length: amount }, (_, index) => {
    const [a, b] = [even(index, 0.618034), even(index, 0.7548777)];
    if (index % 12 === 0)
      return { x: middle + Math.cos(a * Math.PI * 2) * 3 * Math.sqrt(b), y: middle + Math.sin(a * Math.PI * 2) * 3 * Math.sqrt(b), size: 1 };
    const at = line[Math.floor(a * 128)] as DOMPoint;
    const turn = ((index % 3) * Math.PI * 2) / 3;
    const [x, y] = [at.x - middle + Math.cos(b * 40) * 1.4 * Math.sqrt(b), at.y - middle + Math.sin(b * 40) * 1.4 * Math.sqrt(b)];
    return {
      x: middle + x * Math.cos(turn) - y * Math.sin(turn),
      y: middle + x * Math.sin(turn) + y * Math.cos(turn),
      size: 1 - 0.6 * Math.min(1, Math.hypot(x, y) / 28),
    };
  });
}

/** Gives every star the spot of the mark that lies in its direction, so that the mark opens instead of breaking. */
function spotsFor(home: Float32Array, mark: DOMRect) {
  const amount = home.length / 2;
  const scale = mark.width / 64;
  const focus = { x: mark.x + mark.width / 2, y: mark.y + mark.height / 2 };
  const stars = Array.from({ length: amount }, (_, index) => ({
    index,
    x: (home[index * 2] ?? 0) - focus.x,
    y: (home[index * 2 + 1] ?? 0) - focus.y,
  }));
  const spots = markSpots(amount).map((spot) => ({ ...spot, x: (spot.x - middle) * scale, y: (spot.y - middle) * scale }));
  const far = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y);
  const around = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.atan2(a.y, a.x) - Math.atan2(b.y, b.x);
  stars.sort(far);
  spots.sort(far);
  const from = new Float32Array(amount * 3);
  for (let start = 0; start < amount; start += 90) {
    const ring = spots.slice(start, start + 90).sort(around);
    for (const [at, star] of stars
      .slice(start, start + 90)
      .sort(around)
      .entries()) {
      const spot = ring[at];
      if (spot) from.set([focus.x + spot.x, focus.y + spot.y, spot.size * Math.max(0.75, scale)], star.index * 3);
    }
  }
  return from;
}

/** The mark of the update opens into the sky that the next page loads under. */
export function StarPassage({ departing }: { departing: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sky = starSky();
    return () => {
      if (!sky?.canvas.isConnected) sky?.stop();
    };
  }, []);
  useLayoutEffect(() => {
    const element = host.current;
    const mark = element?.closest('.recovery-scene')?.querySelector('.recovery-scene-content > .orbis-logo')?.getBoundingClientRect();
    const sky = departing && element && mark?.width ? starSky() : null;
    if (!sky || !element || !mark) return;
    sky.place(element);
    sky.rise({ x: mark.x + mark.width / 2, y: mark.y + mark.height / 2 }, (home) => spotsFor(home, mark));
    const scene = element.closest<HTMLElement>('.recovery-scene');
    if (scene) scene.dataset.rising = '';
    return () => {
      delete scene?.dataset.rising;
    };
  }, [departing]);
  return <div ref={host} className="star-passage" />;
}
