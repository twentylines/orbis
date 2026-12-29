import { useMutation } from '@tanstack/react-query';
import { QRCodeSVG } from 'qrcode.react';
import { useState } from 'react';
import { toast } from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { disableTotpMutation, getTotpUriMutation, setupTotpMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Grow } from '@/components/ui/Grow/Grow';
import { Input } from '@/components/ui/Input';
import { OtpInput } from '@/components/ui/OtpInput/OtpInput';
import { useAppContext } from '@/context/app-context';
import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { AccountDialog } from '../account-dialog/account-dialog';
import { SettingRow } from '../setting-rows/setting-rows';

export function TwoFactorRow({ totpEnabled }: { totpEnabled: boolean }) {
  const { t } = useTranslation();
  const showError = useErrorToast();
  const { refreshAppContext } = useAppContext();
  const [open, setOpen] = useState(false);
  const [secret, setSecret] = useState<{ key: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  /** What the popup is about stays while it closes. */
  const [turningOff, setTurningOff] = useState(false);

  const start = useMutation({
    meta: { invalidates: false },
    ...getTotpUriMutation(),
    onError: showError,
    onSuccess: (data) => {
      if (data) setSecret({ key: data.key, uri: data.uri });
    },
  });
  const done = (message: string) => {
    setOpen(false);
    toast.success(t(message));
    refreshAppContext();
  };
  const turnOn = useMutation({
    ...setupTotpMutation(),
    onError: (error) => {
      setCode('');
      showError(error);
    },
    onSuccess: () => done('SETTINGS_SECURITY_2FA_ENABLE_SUCCESS'),
  });
  const turnOff = useMutation({
    ...disableTotpMutation(),
    onError: showError,
    onSuccess: () => done('SETTINGS_SECURITY_2FA_DISABLE_SUCCESS'),
  });
  const pending = start.isPending || turnOn.isPending || turnOff.isPending;
  const step = secret && !turningOff ? 'code' : 'password';
  return (
    <SettingRow id="setting-two-factor" label={t('SETTINGS_SECURITY_2FA_TITLE')} detail={totpEnabled ? 'On' : 'Off'}>
      <Button
        type="button"
        variant="outline"
        aria-label={t(totpEnabled ? 'SETTINGS_SECURITY_DISABLE_2FA' : 'SETTINGS_SECURITY_ENABLE_2FA')}
        onClick={() => {
          setSecret(null);
          setCode('');
          setTurningOff(totpEnabled);
          setOpen(true);
        }}
      >
        {totpEnabled ? 'Turn off' : 'Turn on'}
      </Button>
      <AccountDialog
        open={open}
        onOpenChange={setOpen}
        title={t('SETTINGS_SECURITY_2FA_TITLE')}
        action={turningOff ? 'Turn off' : step === 'code' ? 'Turn on' : 'Next'}
        danger={turningOff}
        pending={pending}
        disabled={step === 'code' && code.trim().length < 6}
        onSubmit={(form) => {
          if (step === 'code') return turnOn.mutate({ body: { code } });
          const password = String(form.get('password') ?? '');
          if (password) (turningOff ? turnOff : start).mutate({ body: { password } });
        }}
      >
        <Grow step={step}>
          {step === 'code' && secret ? (
            <div className="account-dialog-body">
              <p>{t('SETTINGS_SECURITY_SCAN_QR_CODE')}</p>
              <span className="account-dialog-qr">
                <QRCodeSVG value={secret.uri} size={168} />
              </span>
              <Input name="secret key" label="Or enter this key" value={secret.key} readOnly />
              <p>{t('SETTINGS_SECURITY_ENTER_2FA_CODE')}</p>
              <OtpInput value={code} valueLength={6} onChange={setCode} />
            </div>
          ) : (
            <Input
              name="password"
              type="password"
              label={t('SETTINGS_SECURITY_FORM_CURRENT_PASSWORD')}
              autoComplete="current-password"
              disabled={pending}
            />
          )}
        </Grow>
      </AccountDialog>
    </SettingRow>
  );
}
