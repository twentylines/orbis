import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import type { AppInfo, AppStatus } from '@/types/app.types';
import { useTranslation } from 'react-i18next';
import { useDrafts } from '@/desktop/page-frame';
import { LateAppSettingsEditor } from './late-app-settings-editor';

interface IProps {
  info: AppInfo;
  config: Record<string, unknown>;
  revision?: string;
  isOpen: boolean;
  onClose: () => void;
  status?: AppStatus;
}

export function UpdateSettingsDialog({ info, config, revision, isOpen, onClose }: IProps) {
  const { t } = useTranslation();
  const drafts = useDrafts();
  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (open) return;
        if (drafts) void drafts.mayDiscard().then((agreed) => agreed && onClose());
        else onClose();
      }}
    >
      <PressedDialogContent size="md" className="app-settings-dialog" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t('APP_UPDATE_SETTINGS_FORM_TITLE', { name: info.id })}</DialogTitle>
        </DialogHeader>
        {isOpen ? <LateAppSettingsEditor key={info.urn} info={info} config={config} revision={revision} onSaved={onClose} /> : null}
      </PressedDialogContent>
    </Dialog>
  );
}
