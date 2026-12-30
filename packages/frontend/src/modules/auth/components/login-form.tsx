import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import React from 'react';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';
import { AuthError, type AuthProblem } from './auth-stages';
import { isSignInIdentifier, isSignInPassword, signInIdentifierMessage, signInPasswordMessage } from '../sign-in-fields';
import { PasskeySignIn } from './passkey-sign-in';
import { SecureConnectionIndicator } from '@/components/secure-connection-indicator';

type FormValues = { username: string; password: string };

interface IProps {
  onSubmit: (values: FormValues) => void;
  loading: boolean;
  loginType: string;
  onPasskey: () => void;
  warmPasskey: () => void;
  passkeyAvailable: boolean;
  passkeyReason?: string;
  problem?: AuthProblem;
  onEdit: () => void;
}

export const LoginForm: React.FC<IProps> = ({
  loading,
  onSubmit,
  loginType,
  onPasskey,
  warmPasskey,
  passkeyAvailable,
  passkeyReason,
  problem,
  onEdit,
}) => {
  const { t } = useTranslation();
  const location = useLocation();
  const {
    register,
    handleSubmit,
    formState: { errors },
    getValues,
    setFocus,
    watch,
  } = useForm<FormValues>();

  const watchUsername = watch('username');
  const watchPassword = watch('password');

  const refused = Boolean(problem) && !loading;
  const invalid = Boolean(problem && !problem.wait);
  const describedBy = problem ? 'credentials-feedback' : undefined;
  React.useEffect(() => {
    if (refused && getValues('password')) setFocus('password', { shouldSelect: true });
  }, [refused, getValues, setFocus]);

  const isDisabled = !watchUsername?.trim() || !watchPassword;

  return (
    <>
      <h2 part="login.title" className="desktop-auth-heading">
        {t('AUTH_LOGIN_TITLE', { type: loginType })}
        <SecureConnectionIndicator compact />
      </h2>
      <form part="login.form" data-status={loading ? 'busy' : undefined} onSubmit={handleSubmit(onSubmit)} onChange={onEdit}>
        <Input
          {...register('username', { validate: isSignInIdentifier })}
          animateCharacters
          name="username"
          label="Username or email"
          error={errors.username ? signInIdentifierMessage : undefined}
          isInvalid={invalid}
          aria-describedby={describedBy}
          disabled={loading}
          type="text"
          autoCapitalize="none"
          autoCorrect="off"
          className="mb-3"
          autoComplete="username"
        />
        <Input
          {...register('password', { validate: isSignInPassword })}
          animateCharacters
          name="password"
          label={t('AUTH_FORM_PASSWORD')}
          error={errors.password ? signInPasswordMessage : undefined}
          isInvalid={invalid}
          aria-describedby={describedBy}
          disabled={loading}
          type="password"
          className="mb-3 password-input"
          autoComplete="current-password"
        />
        <AuthError id="credentials-feedback" problem={problem} />
        <div className="form-footer desktop-login-actions">
          <Button
            disabled={isDisabled || loading || Boolean(problem?.wait)}
            aria-busy={loading || undefined}
            type="submit"
            intent="primary"
            className="w-100"
          >
            {t('AUTH_LOGIN_SUBMIT')}
          </Button>
          <div className="desktop-login-passkey">
            <PasskeySignIn available={passkeyAvailable} loading={loading} reason={passkeyReason} onPasskey={onPasskey} warmPasskey={warmPasskey} />
          </div>
          <div className="form-text desktop-login-recovery">
            <Link part="link" to={`/reset-password${location.search}`}>
              {t('AUTH_FORM_FORGOT')}
            </Link>
          </div>
        </div>
      </form>
    </>
  );
};
