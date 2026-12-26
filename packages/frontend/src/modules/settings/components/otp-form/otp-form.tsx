import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { disableTotpMutation, getTotpUriMutation, setupTotpMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { Input } from '@/components/ui/Input';
import { OtpInput } from '@/components/ui/OtpInput/OtpInput';
import { Switch } from '@/components/ui/Switch/Switch';
import { useAppContext } from '@/context/app-context';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import type { TranslatableError } from '@/types/error.types';
import { useMutation } from '@tanstack/react-query';
import { QRCodeSVG } from 'qrcode.react';
import React from 'react';
import { toast } from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

type PasswordDialogProps = {
  disclosure: ReturnType<typeof useDisclosure>;
  pending: boolean;
  intent: 'success' | 'danger';
  action: string;
  onPassword: (password: string) => void;
  onSubmit: () => void;
};

const PasswordDialog = ({ disclosure, pending, intent, action, onPassword, onSubmit }: PasswordDialogProps) => {
  const { t } = useTranslation();
  const formId = React.useId();
  return (
    <Dialog open={disclosure.isOpen} onOpenChange={(open: boolean) => disclosure.toggle(open)}>
      <PressedDialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{t('SETTINGS_SECURITY_PASSWORD_NEEDED')}</DialogTitle>
        </DialogHeader>
        <DialogDescription className="d-flex flex-column">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              onSubmit();
            }}
            id={formId}
          >
            <p className="text-muted">{t('SETTINGS_SECURITY_PASSWORD_NEEDED_HINT')}</p>
            <Input
              name="password"
              type="password"
              onChange={(event) => onPassword(event.target.value)}
              label={t('AUTH_FORM_PASSWORD')}
              autoComplete="current-password"
            />
          </form>
        </DialogDescription>
        <DialogFooter>
          <Button loading={pending} type="submit" intent={intent} form={formId}>
            {action}
          </Button>
        </DialogFooter>
      </PressedDialogContent>
    </Dialog>
  );
};

export const OtpForm = (props: { totpEnabled: boolean }) => {
  const { totpEnabled } = props;
  const { t } = useTranslation();
  const showError = useErrorToast();
  const [password, setPassword] = React.useState('');
  const [key, setKey] = React.useState('');
  const [uri, setUri] = React.useState('');
  const [totpCode, setTotpCode] = React.useState('');

  const setupOtpDisclosure = useDisclosure();
  const disableOtpDisclosure = useDisclosure();

  const { refreshAppContext } = useAppContext();

  const getTotpUri = useMutation({
    meta: { invalidates: false },
    ...getTotpUriMutation(),
    onMutate: () => {
      setupOtpDisclosure.close();
    },
    onError: (e: TranslatableError) => {
      setPassword('');
      showError(e);
    },
    onSuccess: (data) => {
      if (!data) return;
      setKey(data.key);
      setUri(data.uri);
    },
  });

  const setupTotp = useMutation({
    ...setupTotpMutation(),
    onError: (e: TranslatableError) => {
      setTotpCode('');
      showError(e);
    },
    onSuccess: () => {
      setTotpCode('');
      setKey('');
      setUri('');
      toast.success(t('SETTINGS_SECURITY_2FA_ENABLE_SUCCESS'));
      refreshAppContext();
    },
  });

  const disableTotp = useMutation({
    ...disableTotpMutation(),
    onMutate: () => {
      disableOtpDisclosure.close();
    },
    onError: (e: TranslatableError) => {
      setPassword('');
      showError(e);
    },
    onSuccess: () => {
      toast.success(t('SETTINGS_SECURITY_2FA_DISABLE_SUCCESS'));
      refreshAppContext();
    },
  });

  const renderSetupQr = () => {
    if (!uri || totpEnabled) return null;

    return (
      <div className="mt-4">
        <div className="mb-4">
          <p className="text-muted">{t('SETTINGS_SECURITY_SCAN_QR_CODE')}</p>
          <QRCodeSVG value={uri} />
        </div>
        <div className="mb-4">
          <p className="text-muted">{t('SETTINGS_SECURITY_ENTER_KEY_MANUALLY')}</p>
          <Input name="secret key" value={key} readOnly />
        </div>
        <div className="mb-4">
          <p className="text-muted">{t('SETTINGS_SECURITY_ENTER_2FA_CODE')}</p>
          <OtpInput value={totpCode} valueLength={6} onChange={(e) => setTotpCode(e)} />
          <Button
            disabled={totpCode.trim().length < 6}
            onClick={() => setupTotp.mutate({ body: { code: totpCode } })}
            intent="success"
            className="mt-3"
          >
            {t('SETTINGS_SECURITY_ENABLE_2FA')}
          </Button>
        </div>
      </div>
    );
  };

  return (
    <>
      {!key && (
        <Switch
          onCheckedChange={(enabled) => (enabled ? setupOtpDisclosure : disableOtpDisclosure).open()}
          checked={totpEnabled}
          label={t('SETTINGS_SECURITY_ENABLE_2FA')}
        />
      )}
      {getTotpUri.isPending && (
        <div className="progress w-50">
          <div className="progress-bar progress-bar-indeterminate bg-green" />
        </div>
      )}
      {renderSetupQr()}
      <PasswordDialog
        disclosure={setupOtpDisclosure}
        pending={getTotpUri.isPending}
        intent="success"
        action={t('SETTINGS_SECURITY_ENABLE_2FA')}
        onPassword={setPassword}
        onSubmit={() => getTotpUri.mutate({ body: { password } })}
      />
      <PasswordDialog
        disclosure={disableOtpDisclosure}
        pending={disableTotp.isPending}
        intent="danger"
        action={t('SETTINGS_SECURITY_DISABLE_2FA')}
        onPassword={setPassword}
        onSubmit={() => disableTotp.mutate({ body: { password } })}
      />
    </>
  );
};
