import type { ComponentProps, CSSProperties } from 'react';
import './Range.css';

type RangeProps = Omit<ComponentProps<'input'>, 'type' | 'value' | 'min' | 'max'> & { value: number; min: number; max: number; dragging: boolean };

export function Range({ value, min, max, dragging, ...input }: RangeProps) {
  return (
    <span className="orbis-range" data-dragging={dragging || undefined} style={{ '--range-position': (value - min) / (max - min) } as CSSProperties}>
      <span className="orbis-range-track" aria-hidden="true">
        <span className="orbis-range-fill" />
      </span>
      <span className="orbis-range-thumb" aria-hidden="true" />
      <input {...input} part="slider" type="range" min={min} max={max} value={value} />
    </span>
  );
}
