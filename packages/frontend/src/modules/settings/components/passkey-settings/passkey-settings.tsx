import { leaveForGood } from '@/lib/departure';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Switch } from '@/components/ui/Switch/Switch';
import {
  addPasskey,
  browserPasskeyReason,
  cancelPasskeyCeremony,
  passkeyErrorMessage,
  passkeyListOptions,
  removePasskey,
  updatePasskeyPolicy,
  warmPasskeyClient,
  type PasskeyCredential,
} from '@/modules/auth/passkeys/passkey-api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { IconFingerprint } from '@tabler/icons-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { httpsSettingsPath, httpsSetupVisible } from '@/desktop/secure-access';
import { AccountDialog } from '../account-dialog/account-dialog';
import { SettingCard, SettingRow } from '../setting-rows/setting-rows';

export function PasskeySettings({ totpEnabled }: { totpEnabled: boolean }) {
  const listOptions = passkeyListOptions();
  const list = useQuery({ ...listOptions, queryKey: [...listOptions.queryKey, totpEnabled] });
  const queryClient = useQueryClient();
  const [browserReason] = useState(browserPasskeyReason);
  const [dialog, setDialog] = useState<'add' | 'policy' | PasskeyCredential | null>(null);
  /** What the popup is about stays while it closes. */
  const [shown, setShown] = useState<'add' | 'policy' | PasskeyCredential>('add');
  const [requireCode, setRequireCode] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(true);
  const running = useRef(false);
  const generation = useRef(0);
  const formId = useId();
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      generation.current++;
      if (running.current) cancelPasskeyCeremony();
    };
  }, []);
  const available = Boolean(!browserReason && list.data?.available);
  const unavailable = browserReason ?? list.data?.reason;
  const needsHttps =
    typeof window !== 'undefined' && httpsSetupVisible(window.location.protocol) && (!window.isSecureContext || list.data?.available === false);
  const open = (value: 'add' | 'policy' | PasskeyCredential) => {
    setShown(value);
    setError('');
    setName('');
    setPassword('');
    setTotpCode('');
    setDialog(value);
  };
  const close = () => {
    if (pending && dialog !== 'add') return;
    generation.current++;
    if (running.current) cancelPasskeyCeremony();
    running.current = false;
    setPending(false);
    setDialog(null);
    setName('');
    setPassword('');
    setTotpCode('');
    setError('');
  };
  const submit = async () => {
    if (!dialog || running.current || !password || (totpEnabled && !/^\d{6}$/.test(totpCode)) || (dialog === 'add' && !name.trim())) return;
    const version = ++generation.current;
    const current = () => active.current && generation.current === version;
    running.current = true;
    setPending(true);
    setError('');
    const confirmation = { password, totpCode: totpEnabled ? totpCode : undefined };
    setPassword('');
    setTotpCode('');
    try {
      if (dialog === 'add') {
        await addPasskey({ ...confirmation, name: name.trim() }, current);
        await queryClient.invalidateQueries({ queryKey: passkeyListOptions().queryKey });
        if (current()) {
          setPending(false);
          setDialog(null);
        }
      } else if (dialog === 'policy') {
        await updatePasskeyPolicy({ ...confirmation, requireTotpAfterPasskey: requireCode });
        await queryClient.invalidateQueries({ queryKey: passkeyListOptions().queryKey });
        if (current()) {
          setPending(false);
          setDialog(null);
        }
      } else {
        await removePasskey({ ...confirmation, id: dialog.id });
        if (current()) {
          leaveForGood();
          window.location.replace('/login');
        }
      }
    } catch (reason) {
      if (current()) setError(passkeyErrorMessage(reason));
    } finally {
      if (current()) {
        running.current = false;
        setPending(false);
      }
    }
  };

  const credentials = list.data?.credentials ?? [];
  const policy = list.data?.policy;
  const removing = typeof shown === 'object';
  return (
    <SettingCard
      id="setting-passkeys"
      title="Passkeys"
      tab="Users"
      action={
        needsHttps ? (
          <Button asChild variant="outline">
            <Link to={httpsSettingsPath}>Set up HTTPS</Link>
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            disabled={!available || pending}
            aria-label="Add passkey"
            onClick={() => open('add')}
            onPointerEnter={warmPasskeyClient}
            onFocus={warmPasskeyClient}
          >
            Add
          </Button>
        )
      }
    >
      {list.isPending ? <output className="setting-quiet">Reading your passkeys…</output> : null}
      {list.isError ? (
        <SettingRow label="Your passkeys could not be read" detail={passkeyErrorMessage(list.error)}>
          <Button type="button" variant="outline" onClick={() => void list.refetch()}>
            Try again
          </Button>
        </SettingRow>
      ) : null}
      {credentials.map((credential) => (
        <SettingRow
          key={credential.id}
          icon={<IconFingerprint size={22} aria-hidden="true" />}
          label={credential.name}
          detail={
            credential.host && credential.host !== window.location.hostname
              ? `Works on ${credential.host}`
              : credential.lastUsedAt
                ? `Last used ${new Date(credential.lastUsedAt).toLocaleDateString()}`
                : `Added ${new Date(credential.createdAt).toLocaleDateString()}`
          }
        >
          <Button
            type="button"
            variant="outline"
            disabled={!list.data?.available || pending}
            aria-label={`Remove ${credential.name}`}
            onClick={() => open(credential)}
          >
            Remove
          </Button>
        </SettingRow>
      ))}
      {policy && (credentials.length > 0 || policy.requireTotpAfterPasskey) ? (
        <SettingRow
          label="Also ask for a code"
          labelId={`${formId}-policy`}
          htmlFor={`${formId}-policy-switch`}
          detail={totpEnabled ? 'Two-factor authentication after a passkey' : 'Turn on two-factor authentication first'}
        >
          <Switch
            id={`${formId}-policy-switch`}
            aria-labelledby={`${formId}-policy`}
            aria-describedby={`${formId}-policy-detail`}
            checked={policy.requireTotpAfterPasskey}
            disabled={!list.data?.available || pending || (!policy.requireTotpAfterPasskey && (!totpEnabled || !credentials.length))}
            onCheckedChange={(checked) => {
              setRequireCode(checked);
              open('policy');
            }}
          />
        </SettingRow>
      ) : null}
      {needsHttps ? (
        <p className="setting-quiet">Passkeys need HTTPS.</p>
      ) : unavailable ? (
        <p className="setting-quiet">{unavailable}</p>
      ) : list.data && !credentials.length ? (
        <p className="setting-quiet">Sign in with your fingerprint, face or a security key instead of the password.</p>
      ) : null}

      <AccountDialog
        open={dialog !== null}
        onOpenChange={(value) => {
          if (!value) close();
        }}
        title={
          removing ? `Remove ${shown.name}?` : shown === 'add' ? 'Add a passkey' : requireCode ? 'Also ask for a code?' : 'No longer ask for a code?'
        }
        text={removing ? 'Signs you out on every device.' : undefined}
        action={removing ? 'Remove' : shown === 'add' ? 'Add' : 'Save'}
        danger={removing}
        pending={pending && dialog !== 'add'}
        disabled={pending || !password || (shown === 'add' && !name.trim()) || (totpEnabled && !/^\d{6}$/.test(totpCode))}
        onSubmit={() => void submit()}
      >
        {shown === 'add' ? (
          <Input
            name={`${formId}-name`}
            label="Name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={60}
            required
            disabled={pending}
            autoComplete="off"
            placeholder="My laptop"
          />
        ) : null}
        <Input
          name={`${formId}-password`}
          label="Current password"
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
          disabled={pending}
          autoComplete="current-password"
        />
        {totpEnabled ? (
          <Input
            name={`${formId}-totp`}
            label="Authentication code"
            value={totpCode}
            onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, ''))}
            maxLength={6}
            pattern="[0-9]{6}"
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            disabled={pending}
          />
        ) : null}
        {pending && shown === 'add' ? <output>Confirm the passkey in your browser…</output> : null}
        {error ? (
          <p className="setting-row-problem" role="alert">
            {error}
          </p>
        ) : null}
      </AccountDialog>
    </SettingCard>
  );
}
