import { readDownloadProgress } from '@/desktop/download-progress';
import { formatBackupBytes } from '@/modules/system-backups/contracts';
import { RecoveryProgressBar } from './recovery-progress';

export function UpdateDownloadProgress({
  value,
  lastReported = false,
  verified = false,
}: {
  value: unknown;
  lastReported?: boolean;
  verified?: boolean;
}) {
  const download = readDownloadProgress(value);
  if (!download) return null;
  if (download.alreadyCached) return <output>Update files are already downloaded.</output>;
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
  const label = lastReported
    ? 'Last confirmed download'
    : complete
      ? 'Download complete'
      : download.phase === 'extracting'
        ? 'Unpacking update'
        : 'Downloading files';
  return (
    <div className="recovery-progress update-download-progress" aria-live="polite">
      <div className="recovery-progress-heading">{label}</div>
      <RecoveryProgressBar label={label} percentage={percentage} variant={percentage === undefined ? 'scan' : 'bar'} />
      <small>
        {verified
          ? download.totalBytes
            ? `${formatBackupBytes(download.totalBytes)} verified`
            : 'Update files verified.'
          : download.phase === 'extracting'
            ? download.layersTotal > 0
              ? `${download.layersComplete.toLocaleString()} of ${download.layersTotal.toLocaleString()} layers ready`
              : `${download.layersComplete.toLocaleString()} image ${download.layersComplete === 1 ? 'layer' : 'layers'} ready`
            : download.totalBytes === null
              ? `${formatBackupBytes(download.currentBytes)} downloaded (${complete ? 'total unavailable' : 'total pending'})`
              : `${formatBackupBytes(download.currentBytes)} of ${formatBackupBytes(download.totalBytes)}`}
      </small>
    </div>
  );
}
