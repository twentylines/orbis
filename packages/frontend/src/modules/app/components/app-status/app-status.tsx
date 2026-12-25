import type { AppStatus as AppStatusType } from '@/types/app.types';
import './app-status.css';
import clsx from 'clsx';
import type React from 'react';
import { useTranslation } from 'react-i18next';
import { appMark } from '@/desktop/container-health';

export const AppStatus: React.FC<{ lite?: boolean; status: AppStatusType; mark?: ReturnType<typeof appMark> }> = ({
  status,
  lite,
  mark = appMark(status, { state: 'unknown' }),
}) => {
  const { t } = useTranslation();

  const formattedStatus = t(`APP_STATUS_${status.toUpperCase()}`);

  const classes = clsx('status-dot status-gray', {
    'status-dot-animated status-green': status === 'running',
    'status-red': status === 'stopped',
  });

  if (status === 'missing') return null;

  return (
    <div part="status" {...mark} className="appStatus">
      <span part="status.icon" className={classes} aria-hidden="true" />
      <span part="status.label" className={lite ? 'visually-hidden' : 'orbis-control-label text-muted'}>
        {formattedStatus}
      </span>
    </div>
  );
};
