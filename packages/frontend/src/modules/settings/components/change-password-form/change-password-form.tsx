import { arktypeResolver } from '@hookform/resolvers/arktype';
import { useMutation } from '@tanstack/react-query';
import { type } from 'arktype';
import { useId, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { changePasswordMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { leaveForGood } from '@/lib/departure';
import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { AccountDialog } from '../account-dialog/account-dialog';
import { SettingRow } from '../setting-rows/setting-rows';

export function PasswordRow() {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  return (
    <SettingRow id="setting-password" label="Password">
      <Button type="button" variant="outline" aria-label="Change password" onClick={() => setOpen(true)}>
        Change
      </Button>
      <AccountDialog
        open={open}
        onOpenChange={setOpen}
        title={t('SETTINGS_SECURITY_CHANGE_PASSWORD_TITLE')}
        text="Signs you out on every device."
        action={t('SAVE')}
        pending={pending}
        formId={id}
      >
        <ChangePasswordForm id={id} onPending={setPending} />
      </AccountDialog>
    </SettingRow>
  );
}

export const ChangePasswordForm = ({ id, onPending }: { id?: string; onPending?: (pending: boolean) => void }) => {
  const { t } = useTranslation();
  const showError = useErrorToast();

  const schema = type({
    currentPassword: type('string').atLeastLength(1),
    newPassword: type('string')
      .atLeastLength(8)
      .configure({ message: t('SETTINGS_SECURITY_FORM_PASSWORD_LENGTH') }),
    newPasswordConfirm: type('string')
      .atLeastLength(8)
      .configure({ message: t('SETTINGS_SECURITY_FORM_PASSWORD_LENGTH') })
      // cross-field validation (match `newPassword`)
      .narrow((confirm, ctx) => confirm === (ctx.root as { newPassword?: string }).newPassword)
      .configure({ message: t('SETTINGS_SECURITY_FORM_PASSWORD_MATCH') }),
  });

  type FormValues = typeof schema.infer;

  const changePassword = useMutation({
    ...changePasswordMutation(),
    onMutate: () => onPending?.(true),
    onError: (error) => {
      onPending?.(false);
      showError(error);
    },
    onSuccess: () => {
      leaveForGood();
      window.location.replace('/login');
    },
  });

  const {
    register,
    getValues,
    handleSubmit,
    formState: { errors },
  } = useForm<FormValues>({
    resolver: arktypeResolver(schema),
  });
  const mismatch = Boolean(errors.newPasswordConfirm && getValues('newPassword') !== getValues('newPasswordConfirm'));

  return (
    <form id={id} onSubmit={handleSubmit((values) => changePassword.mutate({ body: values }))}>
      <Input
        disabled={changePassword.isPending}
        {...register('currentPassword')}
        error={errors.currentPassword?.message}
        type="password"
        label={t('SETTINGS_SECURITY_FORM_CURRENT_PASSWORD')}
        autoComplete="current-password"
      />
      <Input
        disabled={changePassword.isPending}
        {...register('newPassword', { deps: 'newPasswordConfirm' })}
        error={errors.newPassword?.message}
        isInvalid={mismatch}
        aria-describedby={mismatch ? 'newPasswordConfirm-error' : undefined}
        type="password"
        label={t('SETTINGS_SECURITY_FORM_NEW_PASSWORD')}
        autoComplete="new-password"
      />
      <Input
        disabled={changePassword.isPending}
        {...register('newPasswordConfirm')}
        error={errors.newPasswordConfirm?.message}
        type="password"
        label={t('SETTINGS_SECURITY_FORM_CONFIRM_PASSWORD')}
        autoComplete="new-password"
      />
    </form>
  );
};
