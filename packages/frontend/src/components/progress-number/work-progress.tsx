import type { CSSProperties, ReactNode } from 'react';
import { useLook } from '@/modules/themes/active-look';
import { ProgressNumber } from './progress-number';

type Props = {
  label: string;
  /** 0 to 100, or nothing while nobody knows. */
  value: number | undefined;
  className?: string;
  /** What a theme shows instead: its own bar. */
  children?: ReactNode;
};

export const shareOf = (done: number, total: number | null | undefined) => (total ? Math.min(100, Math.max(0, (done / total) * 100)) : undefined);

/** How far work is, as a number that counts up. */
export function WorkProgress({ label, value, className, children }: Props) {
  const themed = Boolean(useLook()?.theme);
  if (themed && children) return children;
  if (value === undefined) return <span className="visually-hidden" role="progressbar" aria-label={label} aria-busy="true" />;
  return (
    <span
      className={['work-number', className].filter(Boolean).join(' ')}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value)}
    >
      <ProgressNumber value={value} />
    </span>
  );
}

/** The picture of what is being worked on. It gets sharper the further the work is, and breathes while nobody knows. */
export function WorkPicture({ value, children }: { value: number | undefined; children: ReactNode }) {
  const themed = Boolean(useLook()?.theme);
  if (themed) return children;
  return (
    <span
      className="work-picture"
      data-unknown={value === undefined ? '' : undefined}
      style={{ '--left': value === undefined ? undefined : (1 - value / 100).toFixed(3) } as CSSProperties}
    >
      {children}
    </span>
  );
}
