import { appDetailsChanged } from '@/desktop/app-event-cache';
import { getTemplateDiff, syncWithTemplate, type TemplateDiffDto } from '@/api-client';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogSection, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { TranslatableError } from '@/types/error.types';
import { useMutation } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useState, type RefObject } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import '../app-form-confirm.css';

const TemplateDiff = lazy(() => import('./template-diff').then((module) => ({ default: module.TemplateDiff })));

interface TemplateSyncDialogProps {
  appUrn: string;
  anchor: RefObject<HTMLButtonElement | null>;
  isOpen: boolean;
  onClose: () => void;
}

export const TemplateSyncDialog = ({ appUrn, anchor, isOpen, onClose }: TemplateSyncDialogProps) => {
  const { t } = useTranslation();
  const [showDiff, setShowDiff] = useState(false);
  const [diff, setDiff] = useState<TemplateDiffDto | null>(null);
  const toastId = `template-sync:${appUrn}`;

  // Each explicit request needs a fresh comparison before offering to overwrite anything.
  useEffect(() => {
    if (!isOpen) return;
    toast.remove(toastId);
    const controller = new AbortController();
    const { signal } = controller;
    getTemplateDiff({ path: { urn: appUrn }, signal, throwOnError: true })
      .then(({ data }) => {
        if (signal.aborted) return;
        if (typeof data?.hasChanges !== 'boolean') throw new Error('Invalid template comparison');
        if (data.hasChanges) {
          setDiff(data);
          return;
        }
        toast.success(t('APP_SYNC_NO_CHANGES'), { id: toastId });
        onClose();
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        toast.error(error instanceof TranslatableError ? t(error.message, error.intlParams) : t('APP_SYNC_CHECK_ERROR'), { id: toastId });
        onClose();
      });
    return () => controller.abort();
  }, [isOpen, appUrn, onClose, t, toastId]);

  const syncMutation = useMutation({
    meta: { invalidates: appDetailsChanged(appUrn) },
    mutationFn: () => syncWithTemplate({ path: { urn: appUrn }, throwOnError: true }),
    onSuccess: () => {
      toast.success(t('APP_SYNC_SUCCESS'), { id: toastId });
      onClose();
    },
    onError: (error: TranslatableError) => {
      toast.error(t(error.message || 'APP_SYNC_ERROR', { ...error.intlParams, defaultValue: t('APP_SYNC_ERROR') }), { id: toastId });
    },
  });

  if (!diff) return null;
  const busy = syncMutation.isPending;
  const close = () => {
    if (!busy) onClose();
  };
  return (
    <Dialog
      open={isOpen}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <AnchoredDialogContent
        action
        alignChoices
        size="md"
        anchor={anchor}
        closeDisabled={busy}
        className="app-form-confirm app-template-confirm"
        onCloseAutoFocus={() => {
          setDiff(null);
          setShowDiff(false);
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('APP_SYNC_TITLE')}</DialogTitle>
        </DialogHeader>
        <DialogDescription>{t('APP_SYNC_VERSIONS', { local: diff.localVersion, template: diff.templateVersion })}</DialogDescription>
        <ActionConfirmationChoices
          cancelLabel={t('CANCEL')}
          confirmLabel={t('APP_SYNC_CONFIRM')}
          pending={busy}
          cancelDisabled={busy}
          onCancel={close}
          onConfirm={() => {
            if (!busy && isOpen) syncMutation.mutate();
          }}
        />
        <DialogSection className="app-form-fields">
          <p>{t('APP_SYNC_WARNING')}</p>
          <Button type="button" variant="outline" size="sm" aria-expanded={showDiff} onClick={() => setShowDiff(!showDiff)}>
            {showDiff ? t('APP_SYNC_VIEW_OVERVIEW') : t('APP_SYNC_VIEW_DIFF')}
          </Button>
          {showDiff && (
            <Suspense fallback={<output>{t('APP_ACTION_LOADING')}</output>}>
              <TemplateDiff label={t('APP_SYNC_TITLE')} original={diff.current || ''} template={diff.template || ''} />
            </Suspense>
          )}
        </DialogSection>
      </AnchoredDialogContent>
    </Dialog>
  );
};
