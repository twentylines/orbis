import { arktypeResolver } from '@hookform/resolvers/arktype';
import { useMutation } from '@tanstack/react-query';
import { type } from 'arktype';
import { useId, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { changeUsernameMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { leaveForGood } from '@/lib/departure';
import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { newAccountIdentifier } from '@/modules/auth/account-identifier';
import { AccountDialog } from '../account-dialog/account-dialog';
import { SettingRow } from '../setting-rows/setting-rows';

const schema = type({
  newUsername: newAccountIdentifier,
  password: type('string').atLeastLength(1),
});
type FormValues = typeof schema.infer;

export function UsernameRow({ username }: { username?: string }) {
  const { t } = useTranslation();
  const showError = useErrorToast();
  const id = useId();
  const [open, setOpen] = useState(false);
  const change = useMutation({
    ...changeUsernameMutation(),
    onSuccess: () => {
      leaveForGood();
      window.location.replace('/login');
    },
    onError: showError,
  });
  const { register, handleSubmit, formState, reset } = useForm<FormValues>({ resolver: arktypeResolver(schema) });
  return (
    <SettingRow id="setting-username" label="Username or email" detail={username}>
      <Button
        type="button"
        variant="outline"
        aria-label="Change username or email"
        onClick={() => {
          reset();
          setOpen(true);
        }}
      >
        Change
      </Button>
      <AccountDialog
        open={open}
        onOpenChange={setOpen}
        title="Change username or email"
        text="Signs you out on every device."
        action={t('SAVE')}
        pending={change.isPending}
        formId={id}
      >
        <form id={id} onSubmit={handleSubmit((body) => change.mutate({ body: { ...body, newUsername: body.newUsername.trim() } }))}>
          <div>
            <Input
              error={formState.errors.newUsername?.message}
              disabled={change.isPending}
              type="text"
              label="New username or email"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              {...register('newUsername')}
            />
            <small className="form-text">An email address, or 3–64 letters, numbers, dots, underscores or hyphens.</small>
          </div>
          <Input
            error={formState.errors.password?.message}
            disabled={change.isPending}
            type="password"
            label={t('SETTINGS_SECURITY_FORM_CURRENT_PASSWORD')}
            autoComplete="current-password"
            {...register('password')}
          />
        </form>
      </AccountDialog>
    </SettingRow>
  );
}
