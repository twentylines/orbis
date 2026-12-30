import { WorkProgress } from '@/components/progress-number/work-progress';
import { RecoveryProgressBar } from './recovery-progress';

export function UpdateBackupProgress({ percentage }: { percentage: number | undefined }) {
  return (
    <div className="recovery-progress update-download-progress" aria-live="polite">
      <div className="recovery-progress-heading">Backing up</div>
      <WorkProgress label="Backing up" value={percentage}>
        <RecoveryProgressBar label="Backing up" percentage={percentage} variant={percentage === undefined ? 'scan' : 'bar'} />
      </WorkProgress>
    </div>
  );
}
