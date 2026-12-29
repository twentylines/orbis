import { IconListDetails } from '@tabler/icons-react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogSection, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { NamedChoices } from '@/components/ui/Dialog/NamedChoices';
import { type Elsewhere, onEvery, waitsToo } from '@/modules/updates/pages/update-question';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useEffect, useRef, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router';
import { AppUpdateAccess } from './app-update-access';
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
  /** Other servers with the same update. */
  elsewhere?: Elsewhere;
  /** The server the button belongs to. With `run` it is another one, whose copy can be updated alone. */
  only?: { name: string; run?: () => void };
};

export function AppUpdateReview({
  appName,
  urn,
  currentVersion,
  nextVersion,
  reviewPath,
  returnPath,
  anchor,
  open,
  busy,
  onClose,
  elsewhere,
  only,
}: Props) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const finishUpdate = useRef<(() => void) | null>(null);
  const fullReview = useRef(false);
  useEffect(() => () => finishUpdate.current?.(), []);
  const review = useAppUpdateReview(urn, open);
  const update = useAppUpdateRequest(
    urn,
    () =>
      new Promise<void>((resolve) => {
        finishUpdate.current = resolve;
        onClose();
      }),
  );

  const close = () => {
    if (!update.isPending) onClose();
  };
  const confirm = () => {
    if (review.ready && !busy && !update.isPending) update.mutate({ path: { urn }, body: review.body });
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
        action
        alignChoices
        {...(!currentVersion && !review.access && !elsewhere && { 'aria-describedby': undefined })}
        anchor={anchor}
        closeDisabled={update.isPending}
        aria-busy={review.checking}
        className="app-update-action-review"
        onCloseAutoFocus={(event) => {
          finishUpdate.current?.();
          finishUpdate.current = null;
          const review = fullReview.current;
          fullReview.current = false;
          if (review) {
            event.preventDefault();
            navigate(reviewPath, { state: { from: returnPath } });
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('APP_UPDATE_FORM_TITLE', { name: appName, defaultValue: `Update ${appName}` })}</DialogTitle>
        </DialogHeader>
        {review.access || elsewhere || (currentVersion && nextVersion) ? (
          <DialogDescription className="app-update-action-versions">
            {currentVersion && `${currentVersion} to ${review.access?.version ?? nextVersion}`}
            {elsewhere ? <span>{waitsToo(elsewhere.names)}</span> : null}
            {review.access && <AppUpdateAccess access={review.access} />}
          </DialogDescription>
        ) : null}
        {elsewhere ? (
          <NamedChoices
            cancelLabel={t('APP_ACTION_CANCEL')}
            onCancel={close}
            choices={[
              {
                label: `Only ${only?.name}`,
                disabled: update.isPending || (!only?.run && (!review.ready || busy)),
                onChoose: () => {
                  if (!only?.run) return confirm();
                  onClose();
                  only.run();
                },
              },
              {
                label: onEvery(elsewhere.names),
                pending: update.isPending,
                disabled: !review.ready || busy,
                onChoose: () => {
                  elsewhere.run();
                  confirm();
                },
              },
            ]}
          />
        ) : (
          <ActionConfirmationChoices
            cancelLabel={t('APP_ACTION_CANCEL')}
            confirmLabel={review.submitLabel}
            pending={update.isPending}
            cancelDisabled={update.isPending}
            disabled={!review.ready || busy}
            onCancel={close}
            onConfirm={confirm}
          />
        )}
        <DialogSection className="app-update-action-body">
          {review.failed ? (
            <div className="app-update-action-error">
              <span role="alert">{t('APP_UPDATE_POPUP_REVIEW_ERROR', { defaultValue: "Couldn't load changes" })}</span>
              <Button type="button" variant="outline" loading={review.checking} onClick={review.retry}>
                {t('APP_UPDATE_REVIEW_RETRY', { defaultValue: 'Retry review' })}
              </Button>
            </div>
          ) : null}

          <Link
            className="app-update-review-action"
            aria-disabled={update.isPending || busy}
            tabIndex={update.isPending || busy ? -1 : undefined}
            to={reviewPath}
            state={{ from: returnPath }}
            onClick={(event) => {
              if (update.isPending || busy) {
                event.preventDefault();
                return;
              }
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              fullReview.current = true;
              onClose();
            }}
          >
            <IconListDetails size={18} aria-hidden="true" />
            <span className="orbis-control-label">{t('APP_UPDATE_FULL_REVIEW', { defaultValue: 'Full review' })}</span>
          </Link>
        </DialogSection>
      </AnchoredDialogContent>
    </Dialog>
  );
}
