import { OtpInput } from '@/components/ui/OtpInput/OtpInput';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { AuthBack, AuthError, type AuthProblem } from '../auth-stages';
import { IconLoader2 } from '@tabler/icons-react';

type Props = {
  onSubmit: (totpCode: string) => void;
  loading?: boolean;
  problem?: AuthProblem;
  onEdit: () => void;
  onBack: () => void;
};

export const TotpForm = (props: Props) => {
  const { onSubmit, loading, problem, onEdit, onBack } = props;
  const error = problem?.message;
  const waiting = Boolean(problem?.wait);
  const waited = React.useRef(false);
  const { t } = useTranslation();
  const [totpCode, setTotpCode] = React.useState('');
  const submitted = React.useRef(false);
  const form = React.useRef<HTMLFormElement>(null);
  React.useEffect(() => {
    if (!loading) submitted.current = false;
  }, [loading]);
  React.useEffect(() => {
    if (!error && !waited.current) return;
    setTotpCode('');
    submitted.current = false;
    waited.current = waiting;
    if (waiting) return;
    const focus = requestAnimationFrame(() => {
      if (!form.current?.closest('[inert]')) form.current?.querySelector('input')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(focus);
  }, [error, waiting]);

  return (
    <>
      <h2 part="login.title" className="desktop-auth-heading">
        {t('AUTH_TOTP_TITLE')}
      </h2>
      <form ref={form} part="login.form" data-status={loading ? 'busy' : undefined} onSubmit={(e) => e.preventDefault()}>
        <p part="login.text" className="text-secondary">
          {t('AUTH_TOTP_INSTRUCTIONS')}
        </p>
        <div className="desktop-auth-code-controls">
          <OtpInput
            valueLength={6}
            value={totpCode}
            invalid={Boolean(error) && !waiting}
            describedBy={error ? 'authenticator-feedback' : undefined}
            disabled={loading || waiting}
            onChange={(value) => {
              setTotpCode(value);
              onEdit();
              if (!loading && !submitted.current && /^\d{6}$/.test(value)) {
                submitted.current = true;
                onSubmit(value);
              }
            }}
          />
          {loading && (
            <output part="status" data-status="busy" className="desktop-auth-verifying">
              <IconLoader2 part="status.icon" size={16} aria-hidden="true" />
              <span part="status.label" className="orbis-control-label">
                Verifying code…
              </span>
            </output>
          )}
          <AuthError id="authenticator-feedback" problem={problem} />
        </div>
        <AuthBack onBack={onBack} />
      </form>
    </>
  );
};
