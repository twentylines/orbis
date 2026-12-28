import type { ReactNode, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogSection, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { usePressed } from '@/components/ui/Dialog/pressed';
import { Grow } from '@/components/ui/Grow/Grow';
import '../../app-form-confirm.css';

type Props = {
  name: string;
  /** The version and the store. A placeholder stands there until they are known. */
  about?: string;
  anchor?: RefObject<HTMLElement | null>;
  formId: string;
  isOpen: boolean;
  onClose: () => void;
  /** Nothing can be installed yet. */
  waiting?: boolean;
  busy: boolean;
  refused?: boolean;
  /** Stays while the rest changes. */
  above?: ReactNode;
  /** Names what is shown, so that something else takes its place smoothly. */
  step: string;
  children?: ReactNode;
};

/** Every installation is confirmed here. It grows out of the Install button that was pressed. */
export function InstallPopup({ name, about, anchor, formId, isOpen, onClose, waiting = false, busy, refused, above, step, children }: Props) {
  const { t } = useTranslation();
  const pressed = usePressed(isOpen);
  return (
    <Dialog open={isOpen} onOpenChange={(next) => !next && onClose()}>
      <AnchoredDialogContent
        kind="dialog"
        topLayer={false}
        action
        alignChoices
        size="md"
        anchor={anchor ?? pressed}
        closeDisabled={busy}
        data-dialog="install"
        className="app-form-confirm store-install-confirm"
      >
        <DialogHeader>
          <DialogTitle>{t('APP_INSTALL_FORM_TITLE', { name })}</DialogTitle>
        </DialogHeader>
        <DialogDescription>{about ?? <span className="orbis-skeleton install-version-placeholder" />}</DialogDescription>
        <ActionConfirmationChoices
          cancelLabel={t('APP_ACTION_CANCEL')}
          confirmLabel={t('APP_INSTALL_FORM_SUBMIT_INSTALL')}
          pending={waiting || busy}
          disabled={refused}
          cancelDisabled={busy}
          onCancel={onClose}
          onConfirm={() => {
            const form = document.getElementById(formId);
            if (form instanceof HTMLFormElement) form.requestSubmit();
          }}
        />
        <DialogSection className="app-form-fields store-install-fields" aria-busy={waiting}>
          {above}
          <Grow step={children ? step : 'waiting'}>
            {children ?? (
              <div className="install-options-placeholder" aria-hidden="true">
                <span className="orbis-skeleton" />
              </div>
            )}
          </Grow>
          {refused ? null : <button type="submit" form={formId} hidden />}
        </DialogSection>
      </AnchoredDialogContent>
    </Dialog>
  );
}
