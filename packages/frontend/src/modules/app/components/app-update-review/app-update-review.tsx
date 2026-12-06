import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Switch } from '@/components/ui/Switch';
import { useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { useAppUpdateRequest, useAppUpdateReview } from './use-app-update';
import './app-update-review.css';

type Props = {
  appName: string;
  urn: string;
  currentVersion: string;
  nextVersion: string;
  reviewPath: string;
  returnPath: string;
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  busy?: boolean;
  onClose: () => void;
};

export function AppUpdateReview({ appName, urn, currentVersion, nextVersion, reviewPath, returnPath, anchor, open, busy, onClose }: Props) {
  const { t } = useTranslation();
  const [performBackup, setPerformBackup] = useState(true);
  const review = useAppUpdateReview(urn, open);
  const dismiss = () => {
    setPerformBackup(true);
    onClose();
  };
  const update = useAppUpdateRequest(urn, dismiss);

  const close = () => {
    if (!update.isPending) dismiss();
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent size="sm" presentation="confirmation" restoreFocusTo={anchor} closeDisabled={update.isPending}>
        <DialogHeader>
          <DialogTitle>{t('APP_UPDATE_FORM_TITLE', { name: appName })}</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          {currentVersion} to {nextVersion}
        </DialogDescription>
        <div className="orbis-dialog-section app-update-action-body">
          <Switch
            checked={performBackup}
            onCheckedChange={setPerformBackup}
            disabled={update.isPending}
            label={t('APP_UPDATE_POPUP_BACKUP', { defaultValue: 'Back up first' })}
          />
          {review.failed ? (
            <div className="app-update-action-error">
              <span role="alert">{t('APP_UPDATE_POPUP_REVIEW_ERROR', { defaultValue: "Couldn't load changes" })}</span>
              <Button type="button" variant="outline" loading={review.checking} onClick={review.retry}>
                {t('APP_UPDATE_REVIEW_RETRY', { defaultValue: 'Retry review' })}
              </Button>
            </div>
          ) : review.checking ? (
            <output>{t('APP_ACTION_LOADING')}</output>
          ) : null}
          {!update.isPending && !busy ? (
            <Link to={reviewPath} state={{ from: returnPath, performBackup }} onClick={dismiss}>
              {t('APP_UPDATE_FULL_REVIEW', { defaultValue: 'Full review' })}
            </Link>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={update.isPending} onClick={close}>
            {t('APP_ACTION_CANCEL')}
          </Button>
          <Button
            type="button"
            intent="primary"
            loading={update.isPending}
            disabled={!review.ready || busy}
            onClick={() => {
              if (review.ready && !busy && !update.isPending) update.mutate({ path: { urn }, body: { performBackup } });
            }}
          >
            {t('APP_UPDATE_FORM_SUBMIT')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
