import { readDownloadProgress } from '@/desktop/download-progress';
import { formatBackupBytes } from '@/modules/system-backups/contracts';
import { RecoveryProgressBar } from './recovery-progress';

export function UpdateDownloadProgress({ value, lastReported = false }: { value: unknown; lastReported?: boolean }) {
  const download = readDownloadProgress(value);
  if (!download) return null;
  const complete = download.phase === 'complete';
  const percentage = complete
    ? 100
    : download.phase === 'extracting'
      ? undefined
      : download.totalBytes
        ? Math.min(99, (download.currentBytes / download.totalBytes) * 100)
        : undefined;
  const label = lastReported
    ? 'Last confirmed download'
    : complete
      ? 'Download complete'
      : download.phase === 'extracting'
        ? 'Unpacking update'
        : 'Downloading update';
  return (
    <div className="recovery-progress update-download-progress" aria-live="polite">
      <div className="recovery-progress-heading">
        <span>{label}</span>
        {percentage !== undefined ? <span>{Math.floor(percentage)}%</span> : null}
      </div>
      <RecoveryProgressBar label={label} percentage={percentage} variant={percentage === undefined ? 'scan' : 'bar'} />
      <small>
        {download.alreadyCached
          ? 'Update files are already downloaded.'
          : download.phase === 'extracting'
            ? `${download.layersComplete.toLocaleString()} image ${download.layersComplete === 1 ? 'layer' : 'layers'} ready`
            : download.totalBytes === null
              ? `${formatBackupBytes(download.currentBytes)} downloaded`
              : `${formatBackupBytes(download.currentBytes)} of ${formatBackupBytes(download.totalBytes)}`}
      </small>
    </div>
  );
}
