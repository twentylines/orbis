import { leaveForGood } from '@/lib/departure';
import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { changeUsernameMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { Input } from '@/components/ui/Input';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { arktypeResolver } from '@hookform/resolvers/arktype';
import { useMutation } from '@tanstack/react-query';
import { type } from 'arktype';
import { useId } from 'react';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { newAccountIdentifier, accountIdentifierHint } from '@/modules/auth/account-identifier';

type Props = {
  username?: string;
};

export const ChangeUsernameForm = ({ username }: Props) => {
  const changeUsernameDisclosure = useDisclosure();
  const { t } = useTranslation();
  const showError = useErrorToast();

  const schema = type({
    newUsername: newAccountIdentifier,
    password: type('string').atLeastLength(1),
  });

  const formId = useId();
  type FormValues = typeof schema.infer;

  const changeUsername = useMutation({
    ...changeUsernameMutation(),
    onSuccess: () => {
      leaveForGood();
      window.location.replace('/login');
    },
    onError: showError,
  });

  const { register, handleSubmit, formState } = useForm<FormValues>({
    resolver: arktypeResolver(schema),
  });

  const onSubmit = (body: FormValues) => {
    changeUsername.mutate({ body: { ...body, newUsername: body.newUsername.trim() } });
  };

  return (
    <div className="mb-4">
      <Input disabled type="text" value={username} label="Username or email" autoComplete="username" />
      <Button className="mt-3" onClick={() => changeUsernameDisclosure.open()}>
        Change username or email
      </Button>
      <Dialog open={changeUsernameDisclosure.isOpen} onOpenChange={changeUsernameDisclosure.toggle}>
        <PressedDialogContent size="sm">
          <DialogHeader>
            <DialogTitle>Change username or email</DialogTitle>
          </DialogHeader>
          <DialogDescription className="d-flex flex-column">
            <form onSubmit={handleSubmit(onSubmit)} className="w-100" id={formId}>
              <p className="text-muted">Confirm your password to change your sign-in identifier. This signs out every account session.</p>
              <Input
                error={formState.errors.newUsername?.message}
                disabled={changeUsername.isPending}
                type="text"
                label="New username or email"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                {...register('newUsername')}
              />
              <p className="form-text">{accountIdentifierHint}</p>
              <Input
                className="mt-3"
                error={formState.errors.password?.message}
                disabled={changeUsername.isPending}
                type="password"
                label={t('SETTINGS_SECURITY_CHANGE_USERNAME_FORM_PASSWORD')}
                autoComplete="current-password"
                {...register('password')}
              />
            </form>
          </DialogDescription>
          <DialogFooter>
            <Button loading={changeUsername.isPending} type="submit" intent="success" form={formId}>
              {t('SAVE')}
            </Button>
          </DialogFooter>
        </PressedDialogContent>
      </Dialog>
    </div>
  );
};
