import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Switch } from '@/components/ui/Switch';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router';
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
  const navigate = useNavigate();
  const finishUpdate = useRef<(() => void) | null>(null);
  const fullReview = useRef<{ performBackup: boolean } | null>(null);
  useEffect(() => () => finishUpdate.current?.(), []);
  const [performBackup, setPerformBackup] = useState(true);
  const review = useAppUpdateReview(urn, open);
  const dismiss = () => {
    setPerformBackup(true);
    onClose();
  };
  const update = useAppUpdateRequest(
    urn,
    () =>
      new Promise<void>((resolve) => {
        finishUpdate.current = resolve;
        dismiss();
      }),
  );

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
      <AnchoredDialogContent
        size="sm"
        expand
        anchor={anchor}
        hideClose
        closeDisabled={update.isPending}
        className="app-update-action-review"
        onCloseAutoFocus={(event) => {
          finishUpdate.current?.();
          finishUpdate.current = null;
          const review = fullReview.current;
          fullReview.current = null;
          if (review) {
            event.preventDefault();
            navigate(reviewPath, { state: { from: returnPath, performBackup: review.performBackup } });
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('APP_UPDATE_FORM_TITLE', { name: appName })}</DialogTitle>
        </DialogHeader>
        <DialogDescription className="app-update-action-versions">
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
            <Link
              to={reviewPath}
              state={{ from: returnPath, performBackup }}
              onClick={(event) => {
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                fullReview.current = { performBackup };
                dismiss();
              }}
            >
              {t('APP_UPDATE_FULL_REVIEW', { defaultValue: 'Full review' })}
            </Link>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" data-confirmation-cancel disabled={update.isPending} onClick={close}>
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
      </AnchoredDialogContent>
    </Dialog>
  );
}
