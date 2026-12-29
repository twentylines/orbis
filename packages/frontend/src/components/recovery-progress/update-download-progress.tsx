import { WorkProgress } from '@/components/progress-number/work-progress';
import { readDownloadProgress } from '@/desktop/download-progress';
import { formatBackupBytes } from '@/modules/system-backups/format-backup';
import { RecoveryProgressBar } from './recovery-progress';

export function UpdateDownloadProgress({ value, verified = false }: { value: unknown; verified?: boolean }) {
  const download = readDownloadProgress(value);
  if (!download || download.alreadyCached) return null;
  const complete = verified || download.phase === 'complete';
  const percentage = complete
    ? 100
    : download.phase === 'extracting'
      ? download.layersTotal
        ? (100 * download.layersComplete) / download.layersTotal
        : undefined
      : download.totalBytes
        ? Math.min(99, (download.currentBytes / download.totalBytes) * 100)
        : undefined;
  const label = complete ? 'Download complete' : download.phase === 'extracting' ? 'Unpacking files' : 'Downloading Orbis';
  return (
    <div className="recovery-progress update-download-progress" aria-live="polite">
      <div className="recovery-progress-heading">{label}</div>
      <WorkProgress label={label} value={percentage}>
        <RecoveryProgressBar label={label} percentage={percentage} variant={percentage === undefined ? 'scan' : 'bar'} />
      </WorkProgress>
      <small>
        {verified
          ? download.totalBytes
            ? `${formatBackupBytes(download.totalBytes)} verified`
            : 'Download verified.'
          : download.phase === 'extracting'
            ? download.layersTotal > 0
              ? `${download.layersComplete.toLocaleString()} of ${download.layersTotal.toLocaleString()} unpacked`
              : `${download.layersComplete.toLocaleString()} ${download.layersComplete === 1 ? 'part' : 'parts'} unpacked`
            : download.totalBytes === null
              ? `${formatBackupBytes(download.currentBytes)} downloaded`
              : `${formatBackupBytes(download.currentBytes)} of ${formatBackupBytes(download.totalBytes)}`}
      </small>
    </div>
  );
}
