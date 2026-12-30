import { WorkProgress } from '@/components/progress-number/work-progress';
import { useOwnTheme } from '@/modules/themes/active-look';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { formatBackupBytes, progressPercent } from '@/modules/system-backups/format-backup';
import type { CSSProperties } from 'react';
import './recovery-progress.css';

type Props = {
  label: string;
  completed?: number;
  total?: number | null;
  settled?: boolean;
  unit?: 'bytes' | 'percent';
};

export function RecoveryProgressBar({ label, percentage, variant = 'bar' }: { label: string; percentage?: number; variant?: 'bar' | 'scan' }) {
  const reduced = useReducedMotion();
  const visible = useWindowVisible();
  return (
    <div
      part="progress"
      data-status={percentage === undefined ? 'busy' : undefined}
      className="recovery-progress-bar"
      data-variant={variant}
      data-known={percentage !== undefined}
      data-motion={!reduced}
      data-visible={visible}
    >
      <progress aria-label={label} max={100} value={percentage} />
      {percentage === undefined ? (
        <span part="progress.bar" className="recovery-progress-scan" aria-hidden="true" />
      ) : (
        <span
          part="progress.bar"
          className="recovery-progress-fill"
          style={{ '--recovery-fill': Math.min(1, Math.max(0, percentage / 100)) } as CSSProperties}
          aria-hidden="true"
        />
      )}
    </div>
  );
}

export function RecoveryProgress({ label, completed = 0, total = null, settled = false, unit = 'bytes' }: Props) {
  const percentage = progressPercent(completed, total, settled);
  const reduced = useReducedMotion();
  const themed = Boolean(useOwnTheme());
  const amount =
    total !== null && unit === 'bytes' ? (
      <small>
        {formatBackupBytes(completed)} of {formatBackupBytes(total)}
      </small>
    ) : null;
  if (!themed)
    return (
      <div className="recovery-progress recovery-progress-number" data-known={percentage !== undefined}>
        <WorkProgress label={label} value={percentage} />
        <span className={percentage === undefined && !settled ? 'work-wait' : undefined}>
          <span>{label}</span>
          {amount}
        </span>
      </div>
    );
  return (
    <div className="recovery-progress" data-reduced={Boolean(reduced)} data-active={!settled} data-known={percentage !== undefined}>
      <div className="recovery-progress-heading">
        <span>{label}</span>
        <span>{percentage === undefined ? 'Working…' : `${percentage}%`}</span>
      </div>
      <RecoveryProgressBar label={label} percentage={percentage} />
      {amount}
    </div>
  );
}
