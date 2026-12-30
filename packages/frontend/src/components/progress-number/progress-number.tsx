import './progress-number.css';
import { useLayoutEffect, useRef } from 'react';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { frameSeconds } from '@/desktop/spring';

const column = Array.from({ length: 11 }, (_, at) => at % 10).join('\n');
/** Where the three columns of digits stand for a percentage. A column only turns while the one after it goes past nine. */
export function digitsAt(percent: number): [number, number, number] {
  const value = Math.max(0, Math.min(100, percent));
  const ones = value % 10;
  const whole = Math.floor(ones);
  const turn = Math.max(0, (ones - whole - 0.45) / 0.55);
  const last = whole + turn * turn * (3 - 2 * turn);
  const carry = last > 9 ? last - 9 : 0;
  const tens = Math.floor(value / 10);
  const next = (tens % 10) + carry;
  return [Math.floor(tens / 10) + Math.max(0, next - 9), next, last];
}

/** A percentage whose digits roll and come to rest on whole numbers. What it is about says the element around it. */
export function ProgressNumber({ value: exact, className }: { value: number; className?: string }) {
  const value = Math.floor(exact);
  const element = useRef<HTMLSpanElement>(null);
  const shown = useRef<number | null>(null);
  /** Kept between two numbers, so counting on never starts from a standstill. */
  const speed = useRef(0);
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    const digits = [...(element.current?.querySelectorAll<HTMLElement>('i') ?? [])];
    const draw = (at: number) => {
      shown.current = at;
      digitsAt(at).forEach((turn, index) => {
        const digit = digits[index];
        if (!digit) return;
        digit.style.transform = `translateY(${(turn * -100) / 11}%)`;
        digit.parentElement?.toggleAttribute('data-off', index === 0 ? at < 99.45 : index === 1 && at < 9.45);
      });
    };
    // A backup that starts again counts from the beginning.
    if (reduced || shown.current === null || value < shown.current) {
      speed.current = 0;
      return draw(value);
    }
    let last = performance.now();
    const pull = value >= 100 ? 9 : 5;
    let frame = requestAnimationFrame(function step(now) {
      const seconds = frameSeconds(now, last);
      last = now;
      const at = shown.current ?? value;
      speed.current += (pull * pull * (value - at) - 2 * pull * speed.current) * seconds;
      const next = Math.min(value, at + speed.current * seconds);
      if (value - next < 0.01) {
        speed.current = 0;
        return draw(value);
      }
      draw(next);
      frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [value, reduced]);
  return (
    <span className={['progress-number', className].filter(Boolean).join(' ')} ref={element} aria-hidden="true">
      {['hundreds', 'tens', 'ones'].map((place) => (
        <span key={place}>
          <i>{column}</i>
        </span>
      ))}
      <u>%</u>
    </span>
  );
}
