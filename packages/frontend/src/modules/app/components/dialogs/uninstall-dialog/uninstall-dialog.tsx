import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { installationInvalidation } from '@/desktop/app-event-cache';
import { uninstallAppMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Switch } from '@/components/ui/Switch/Switch';
import { useAppStatus } from '@/modules/app/helpers/use-app-status';
import type { AppInfo } from '@/types/app.types';
import { useMutation } from '@tanstack/react-query';
import { useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

interface IProps {
  anchor: RefObject<HTMLElement | null>;
  menuItem: RefObject<HTMLElement | null>;
  info: Pick<AppInfo, 'urn' | 'name'>;
  run?: (removeBackups: boolean) => void;
  isOpen: boolean;
  onClose: () => void;
}

export const UninstallDialog = ({ anchor, menuItem, info, run, isOpen, onClose }: IProps) => {
  const { t } = useTranslation();
  const showError = useErrorToast();
  const { setOptimisticStatus } = useAppStatus();

  const [shouldRemoveBackups, setShouldRemoveBackups] = useState(false);
  const closeDialog = () => {
    setShouldRemoveBackups(false);
    onClose();
  };

  const uninstallMutation = useMutation({
    meta: { invalidates: installationInvalidation(info.urn) },
    ...uninstallAppMutation(),
    onError: showError,
    onMutate: () => {
      setOptimisticStatus('uninstalling', info.urn);
      closeDialog();
    },
  });

  return (
    <Dialog
      modal={false}
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) closeDialog();
      }}
    >
      <AnchoredDialogContent data-dialog="uninstall" kind="question" anchor={anchor} menuItem={menuItem} hideClose type="danger" size="sm">
        <DialogHeader>
          <DialogTitle>{t('APP_UNINSTALL_FORM_TITLE', { name: info.name })}</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          <p className="mb-3">
            {t('APP_UNINSTALL_FORM_SUBTITLE')} {t('APP_UNINSTALL_FORM_WARNING')}
          </p>
          <div>
            <Switch
              className="text-start"
              checked={shouldRemoveBackups}
              onCheckedChange={setShouldRemoveBackups}
              label={t('APP_UNINSTALL_FORM_REMOVE_BACKUPS')}
            />
          </div>
        </DialogDescription>
        <DialogFooter>
          <Button type="button" data-confirmation-cancel variant="outline" onClick={closeDialog}>
            {t('CANCEL')}
          </Button>
          <Button
            onClick={() => {
              if (!run) return uninstallMutation.mutate({ path: { urn: info.urn }, body: { removeBackups: shouldRemoveBackups } });
              closeDialog();
              run(shouldRemoveBackups);
            }}
            intent="danger"
          >
            {t('APP_UNINSTALL_FORM_SUBMIT')}
          </Button>
        </DialogFooter>
      </AnchoredDialogContent>
    </Dialog>
  );
};
