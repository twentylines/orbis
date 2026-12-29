import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { Range } from '@/components/ui/Range/Range';
import { SettingRow } from '../components/setting-rows/setting-rows';

export function AppearanceRange({
  id: given,
  label,
  detail,
  value,
  min = 0,
  max,
  unit = '%',
  onChange,
  disabled = false,
  onPreview,
  after,
}: {
  id?: string;
  label: string;
  detail?: string;
  value: number;
  min?: number;
  max: number;
  unit?: string;
  onChange: (value: number) => void;
  disabled?: boolean;
  onPreview?: (value: number) => void;
  after?: ReactNode;
}) {
  const own = useId();
  const id = given ?? own;
  const [draft, setDraft] = useState(value);
  const [dragging, setDragging] = useState(false);
  const current = useRef(value);
  const saved = useRef(value);
  const frame = useRef(0);
  useEffect(() => {
    setDraft(value);
    current.current = value;
    saved.current = value;
  }, [value]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  const commit = useCallback(() => {
    setDragging(false);
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    if (onPreview && current.current !== saved.current) {
      saved.current = current.current;
      onChange(current.current);
    }
  }, [onChange, onPreview]);
  useEffect(() => {
    if (!dragging) return;
    window.addEventListener('pointerup', commit);
    window.addEventListener('pointercancel', commit);
    return () => {
      window.removeEventListener('pointerup', commit);
      window.removeEventListener('pointercancel', commit);
    };
  }, [dragging, commit]);
  return (
    <SettingRow className="appearance-range" label={label} detail={detail} labelId={`${id}-label`} htmlFor={id} field>
      <Range
        id={id}
        min={min}
        max={max}
        step={1}
        value={draft}
        dragging={dragging}
        disabled={disabled}
        aria-valuetext={`${draft}${unit}`}
        onPointerDown={() => setDragging(true)}
        onPointerUp={commit}
        onPointerCancel={commit}
        onLostPointerCapture={commit}
        onKeyUp={commit}
        onBlur={commit}
        onChange={(event) => {
          const next = Number(event.target.value);
          current.current = next;
          setDraft(next);
          if (!onPreview) {
            onChange(next);
            return;
          }
          if (!frame.current)
            frame.current = requestAnimationFrame(() => {
              frame.current = 0;
              onPreview(current.current);
            });
        }}
      />
      <output htmlFor={id}>
        {draft}
        {unit}
      </output>
      {after}
    </SettingRow>
  );
}
