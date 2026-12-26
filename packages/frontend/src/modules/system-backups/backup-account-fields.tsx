import { Input } from '@/components/ui/Input';
import { useAppContext } from '@/context/app-context';
import { BackupApiError } from './backup-api';

export type AccountProblem = { field: 'password' | 'totp'; message: string };

/** A refusal that names the wrong password or code, for the field it belongs to. */
export const accountProblem = (error: unknown): AccountProblem | null =>
  error instanceof BackupApiError && error.reason ? { field: error.reason, message: error.message } : null;

export function BackupAccountFields({
  id,
  label,
  disabled,
  problem,
}: {
  id?: string;
  label: string;
  disabled: boolean;
  problem?: AccountProblem | null;
}) {
  const { user } = useAppContext();
  return (
    <>
      <Input
        name="password"
        id={id && `${id}-password`}
        label={label}
        type="password"
        autoComplete="current-password"
        maxLength={1024}
        required
        disabled={disabled}
        error={problem?.field === 'password' ? problem.message : undefined}
      />
      {user?.totpEnabled ? (
        <Input
          name="totpCode"
          id={id && `${id}-totpCode`}
          label="Authentication code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          minLength={6}
          maxLength={6}
          required
          disabled={disabled}
          error={problem?.field === 'totp' ? problem.message : undefined}
        />
      ) : null}
    </>
  );
}
