import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import type { ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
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
  point?: ConfirmationPoint;
  open: boolean;
  busy?: boolean;
  onClose: () => void;
};

export function AppUpdateReview({ appName, urn, currentVersion, nextVersion, reviewPath, returnPath, anchor, point, open, busy, onClose }: Props) {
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
      modal={false}
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <AnchoredDialogContent action anchor={anchor} point={point} closeDisabled={update.isPending} className="app-update-action-review">
        <DialogHeader>
          <DialogTitle>{t('APP_UPDATE_FORM_TITLE', { name: appName })}</DialogTitle>
        </DialogHeader>
        <div className="modal-body app-update-action-body">
          <DialogDescription>
            {currentVersion} to {nextVersion}
          </DialogDescription>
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
        <ActionConfirmationChoices
          cancelLabel={t('APP_ACTION_CANCEL')}
          confirmLabel={t('APP_UPDATE_FORM_SUBMIT')}
          onCancel={close}
          onConfirm={() => {
            if (review.ready && !busy && !update.isPending) update.mutate({ path: { urn }, body: { performBackup } });
          }}
          pending={update.isPending}
          disabled={!review.ready || busy}
          cancelDisabled={update.isPending}
        />
      </AnchoredDialogContent>
    </Dialog>
  );
}
