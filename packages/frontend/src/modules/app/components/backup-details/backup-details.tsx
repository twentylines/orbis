import { useAppContext } from '@/context/app-context';
import type { AppBackup } from '@/types/app.types';
import i18next from 'i18next';
import './backup-details.css';

const sizeUnits = ['Bytes', 'KB', 'MB', 'GB', 'TB'];

function formatFileSize(bytes: number) {
  if (bytes === 0) return '0 Bytes';
  const index = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${Number.parseFloat((bytes / 1024 ** index).toFixed(2))} ${sizeUnits[index]}`;
}

export const BackupDetails = ({ backup }: { backup: AppBackup }) => {
  const { userSettings } = useAppContext();
  const date = new Date(backup.date);

  return (
    <div className="backup-details">
      <code className="backup-filename">{backup.id}</code>
      <div className="backup-metadata">
        <time dateTime={date.toISOString()}>{date.toLocaleString(i18next.language, { timeZone: userSettings.timeZone })}</time>
        <span className="backup-size">{formatFileSize(backup.size)}</span>
      </div>
    </div>
  );
};
