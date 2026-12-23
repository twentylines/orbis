import { Input } from '@/components/ui/Input';
import { useAppContext } from '@/context/app-context';

export function BackupAccountFields({ id, label, disabled }: { id?: string; label: string; disabled: boolean }) {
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
        />
      ) : null}
    </>
  );
}
