import type { ReactNode } from 'react';
import { useBar, type BarPart } from './bar-context';

/** A button of the bar that opens in its place. What it shows then stands beside it, and never below the bar. */
export function BarTile({
  part,
  label,
  icon,
  badge,
  children,
}: {
  part: BarPart;
  label: string;
  icon: ReactNode;
  badge?: ReactNode;
  children: ReactNode;
}) {
  const { open, setOpen } = useBar();
  const wide = open === part;
  return (
    <>
      <div className="bar-tile" data-wide={wide || undefined}>
        <button type="button" className="bar-tile-button" aria-label={label} aria-expanded={wide} onClick={() => setOpen(wide ? null : part)}>
          {icon}
        </button>
        <div className="bar-room" inert={!wide || undefined}>
          {children}
        </div>
      </div>
      {badge}
    </>
  );
}
