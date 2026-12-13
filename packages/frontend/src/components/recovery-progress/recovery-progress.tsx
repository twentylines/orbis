import { DepthTravel } from './depth-travel';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { formatBackupBytes, progressPercent } from '@/modules/system-backups/contracts';
import type { CSSProperties } from 'react';
import './recovery-progress.css';

type Props = {
  label: string;
  completed?: number;
  total?: number | null;
  settled?: boolean;
  unit?: 'bytes' | 'records';
  journey?: boolean;
};

export function RecoveryProgressBar({ label, percentage, variant = 'bar' }: { label: string; percentage?: number; variant?: 'bar' | 'scan' }) {
  const reduced = useReducedMotion();
  const visible = useWindowVisible();
  return (
    <div className="recovery-progress-bar" data-variant={variant} data-known={percentage !== undefined} data-motion={!reduced} data-visible={visible}>
      <progress aria-label={label} max={100} value={percentage} />
      {percentage === undefined ? (
        <span className="recovery-progress-scan" aria-hidden="true" />
      ) : (
        <span
          className="recovery-progress-fill"
          style={{ '--recovery-fill': Math.min(1, Math.max(0, percentage / 100)) } as CSSProperties}
          aria-hidden="true"
        />
      )}
    </div>
  );
}

export function RecoveryProgress({ label, completed = 0, total = null, settled = false, unit = 'bytes', journey = false }: Props) {
  const percentage = progressPercent(completed, total, settled);
  const reduced = useReducedMotion();
  return (
    <div
      className="recovery-progress"
      data-reduced={Boolean(reduced)}
      data-active={!settled}
      data-known={percentage !== undefined}
      data-journey={journey}
    >
      {journey ? <DepthTravel active={!settled} className="recovery-flight" /> : null}
      <div className="recovery-progress-heading">
        <span>{label}</span>
        <span>{percentage === undefined ? 'Working…' : `${percentage}%`}</span>
      </div>
      <RecoveryProgressBar label={label} percentage={percentage} />
      {total !== null ? (
        <small>
          {unit === 'records'
            ? `${completed.toLocaleString()} of ${total.toLocaleString()} records`
            : `${formatBackupBytes(completed)} of ${formatBackupBytes(total)}`}
        </small>
      ) : null}
    </div>
  );
}
