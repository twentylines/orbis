import { IconFingerprint, IconLock } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { isSha256 } from '@/lib/identifiers';
import { dashboardFetch } from '@/lib/dashboard-session-transport';

export const sentinelReason = (error: unknown) => (error as { reason?: string } | null)?.reason;
export type RecoveryGrant = { recoveryToken: string; expires: number };
/** Sentinel answers these itself, so they work while the dashboard is down. */
export async function sentinelRequest<T>(
  operation: 'unlock' | 'lock' | 'session' | 'control' | 'status' | 'wake',
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  const response = await dashboardFetch(`/recovery/api/${operation}`, {
    keepalive: operation === 'lock',
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    // Suspending answers once the services have stopped.
    signal: AbortSignal.any([AbortSignal.timeout(operation === 'control' ? 70_000 : 20_000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) {
    const refusal = await response.json().catch(() => null);
    const said = refusal?.message;
    const reason = typeof said === 'string' && !said.startsWith('AUTH_ERROR_') ? said : undefined;
    throw Object.assign(new Error(reason ?? 'Sentinel access unavailable'), {
      status: response.status,
      reason,
      job: refusal?.job,
      invalidCode: said === 'AUTH_ERROR_TOTP_INVALID_CODE',
      invalidPasskey: said === 'AUTH_ERROR_INVALID_PASSKEY',
    });
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

const encode = (value: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(value)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const passkeyChallenge = (signal?: AbortSignal) =>
  sentinelRequest<{ challenge: string | null }>('unlock', { passkeyFor: window.location.hostname }, signal).then(({ challenge }) => challenge);

async function askPasskey(challenge: string, signal: AbortSignal) {
  const bytes = Uint8Array.from(atob(challenge.replace(/-/g, '+').replace(/_/g, '/')), (letter) => letter.charCodeAt(0));
  const credential = (await navigator.credentials.get({
    publicKey: { challenge: bytes, rpId: window.location.hostname, userVerification: 'required', timeout: 120_000 },
    signal,
  })) as PublicKeyCredential;
  const { clientDataJSON, authenticatorData, signature } = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    clientDataJSON: encode(clientDataJSON),
    authenticatorData: encode(authenticatorData),
    signature: encode(signature),
  };
}

/** `unreachable` is shown instead while Sentinel does not answer. */
export function SentinelUnlock({ onUnlock, unreachable }: { onUnlock: (value: RecoveryGrant) => void; unreachable?: ReactNode }) {
  const requirements = useQuery({
    queryKey: ['sentinel-unlock'],
    queryFn: ({ signal }) => sentinelRequest<{ requiresTotp: boolean }>('unlock', undefined, signal),
    retry: false,
    refetchInterval: ({ state }) => (state.error ? 5000 : false),
    gcTime: 0,
  });
  const passkeys = useQuery({
    queryKey: ['sentinel-passkey'],
    queryFn: async ({ signal }) => !!(await passkeyChallenge(signal)),
    enabled: window.isSecureContext && 'PublicKeyCredential' in window,
    retry: false,
    gcTime: 0,
  });
  const [signed, setSigned] = useState<Awaited<ReturnType<typeof askPasskey>>>();
  const [message, setMessage] = useState('');
  const [invalid, setInvalid] = useState<'password' | 'code'>();
  const [pending, setPending] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  async function open(proof: (signal: AbortSignal) => Promise<object>) {
    if (controller.current || pending || !requirements.data) return;
    const current = new AbortController();
    controller.current = current;
    setPending(true);
    setMessage('');
    setInvalid(undefined);
    try {
      const body = await proof(current.signal);
      const start = Date.now();
      const { recoveryToken, lifetime } = await sentinelRequest<{ recoveryToken: string; lifetime: number }>('unlock', body, current.signal);
      if (!isSha256(recoveryToken) || !Number.isSafeInteger(lifetime) || lifetime <= 0 || lifetime > 600000) throw new Error();
      if (!current.signal.aborted) onUnlock({ recoveryToken, expires: start + lifetime });
    } catch (error) {
      if (current.signal.aborted) return;
      const { name, status, reason, invalidCode, invalidPasskey } = error as {
        name?: string;
        status?: number;
        reason?: string;
        invalidCode?: boolean;
        invalidPasskey?: boolean;
      };
      if (name === 'NotAllowedError') return;
      if (status !== 400 || !invalidCode) setSigned(undefined);
      if (invalidPasskey || (name && name !== 'Error' && !status)) {
        setMessage('That passkey did not work. Use your password.');
      } else if (status === 400) {
        setInvalid(invalidCode && requirements.data.requiresTotp ? 'code' : 'password');
      } else {
        setMessage(reason ?? 'Unlock is unavailable. Try again in a moment.');
      }
      void requirements.refetch();
    } finally {
      controller.current = null;
      setPending(false);
    }
  }
  function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const totpCode = data.get('code') || undefined;
    form.reset();
    void open(async () => (signed ? { passkey: signed, totpCode } : { password: data.get('password'), totpCode }));
  }
  function unlockWithPasskey() {
    void open(async (signal) => {
      const challenge = await passkeyChallenge(signal);
      if (!challenge) throw new Error();
      const passkey = await askPasskey(challenge, signal);
      setSigned(passkey);
      return { passkey };
    });
  }
  if (requirements.isError && unreachable) return unreachable;
  return (
    <div className="unlock-stage">
      <form className="unlock-panel" onSubmit={unlock}>
        <h1>Unlock Sentinel</h1>
        <p>{signed ? 'Enter the code from your authenticator app.' : 'Enter your Orbis password to access recovery.'}</p>
        <label className="password" hidden={!!signed}>
          <IconLock aria-hidden="true" size={20} />
          <input
            type="password"
            name="password"
            aria-invalid={invalid === 'password'}
            onChange={() => invalid === 'password' && setInvalid(undefined)}
            aria-label="Orbis password"
            placeholder="Orbis password"
            required={!signed}
            maxLength={1024}
            autoComplete="current-password"
            disabled={pending}
          />
        </label>
        {requirements.data?.requiresTotp ? (
          <input
            aria-label="Verification code"
            name="code"
            aria-invalid={invalid === 'code'}
            onChange={() => invalid === 'code' && setInvalid(undefined)}
            placeholder="Verification code"
            required
            autoComplete="one-time-code"
            inputMode="numeric"
            maxLength={6}
            pattern="[0-9]{6}"
          />
        ) : null}
        {invalid ? (
          <span className="sr" role="alert">
            {invalid === 'code' ? 'Incorrect verification code.' : 'Incorrect password.'}
          </span>
        ) : null}
        {message ? <output role="alert">{message}</output> : null}
        {requirements.isError ? (
          <button key="retry" type="button" onClick={() => void requirements.refetch()}>
            Retry connection
          </button>
        ) : (
          <button key="unlock" type="submit" disabled={pending || !requirements.data}>
            {pending ? 'Unlocking…' : 'Unlock'}
          </button>
        )}
        {passkeys.data && !signed && !requirements.isError ? (
          <button type="button" className="quiet" disabled={pending || !requirements.data} onClick={unlockWithPasskey}>
            <IconFingerprint aria-hidden="true" size={18} />
            Use a passkey
          </button>
        ) : null}
      </form>
    </div>
  );
}
