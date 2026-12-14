import { usePreparedReview } from '@/components/ui/Dialog/use-prepared-review';
import { IconListDetails } from '@tabler/icons-react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Switch } from '@/components/ui/Switch';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router';
import { useAppUpdateRequest, useAppUpdateReview } from './use-app-update';
import './app-update-review.css';

type Props = {
  appName: string;
  urn: string;
  currentVersion?: string;
  nextVersion?: string;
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

  const showReview = usePreparedReview(open, review.ready || review.failed, anchor, onClose);
  const close = () => {
    if (!update.isPending) dismiss();
  };
  return (
    <Dialog
      open={showReview}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <AnchoredDialogContent
        size="sm"
        action
        expand={false}
        {...(!currentVersion && { 'aria-describedby': undefined })}
        anchor={anchor}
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
          <DialogTitle>{t('APP_UPDATE_FORM_TITLE', { name: appName, defaultValue: `Update ${appName}` })}</DialogTitle>
        </DialogHeader>
        {currentVersion && nextVersion ? (
          <DialogDescription className="app-update-action-versions">
            {currentVersion} to {nextVersion}
          </DialogDescription>
        ) : null}
        <ActionConfirmationChoices
          cancelLabel={t('APP_ACTION_CANCEL')}
          confirmLabel={t('APP_UPDATE_FORM_SUBMIT')}
          pending={update.isPending}
          cancelDisabled={update.isPending}
          disabled={!review.ready || busy}
          onCancel={close}
          onConfirm={() => {
            if (review.ready && !busy && !update.isPending) update.mutate({ path: { urn }, body: { performBackup } });
          }}
        />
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
          ) : null}
          {!update.isPending && !busy ? (
            <Link
              className="app-update-review-action"
              to={reviewPath}
              state={{ from: returnPath, performBackup }}
              onClick={(event) => {
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                fullReview.current = { performBackup };
                dismiss();
              }}
            >
              <IconListDetails size={18} aria-hidden="true" />
              {t('APP_UPDATE_FULL_REVIEW', { defaultValue: 'Full review' })}
            </Link>
          ) : null}
        </div>
      </AnchoredDialogContent>
    </Dialog>
  );
}
