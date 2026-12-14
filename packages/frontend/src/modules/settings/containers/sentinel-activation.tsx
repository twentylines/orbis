import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/Button';
import { secureAccessPath } from '@/desktop/secure-access';
import { dashboardFetch } from '@/lib/dashboard-session-transport';

const curve = { name: 'ECDSA', namedCurve: 'P-256' };
const proof = { name: 'ECDSA', hash: 'SHA-256' };
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
const encode = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const decode = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

export async function createRecoveryFile(origin: string) {
  const pair = await crypto.subtle.generateKey(curve, true, ['sign', 'verify']);
  const publicKey = await crypto.subtle.exportKey('spki', pair.publicKey);
  const fingerprint = hex(await crypto.subtle.digest('SHA-256', publicKey));
  const contents = JSON.stringify({
    format: 'orbis-update-key-v1',
    origin,
    publicKey: encode(publicKey),
    privateKey: encode(await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
  });
  return { fingerprint, contents };
}

export async function confirmRecoveryFile(text: string, origin: string, fingerprint: string) {
  if (text.length > 2048) return false;
  const file = JSON.parse(text);
  if (file?.format !== 'orbis-update-key-v1' || file.origin !== origin) return false;
  const spki = decode(file.publicKey);
  if (hex(await crypto.subtle.digest('SHA-256', spki)) !== fingerprint) return false;
  const publicKey = await crypto.subtle.importKey('spki', spki, curve, false, ['verify']);
  const privateKey = await crypto.subtle.importKey('pkcs8', decode(file.privateKey), curve, false, ['sign']);
  const message = crypto.getRandomValues(new Uint8Array(32));
  return crypto.subtle.verify(proof, publicKey, await crypto.subtle.sign(proof, privateKey, message), message);
}

async function access(body: { action: 'status' } | { action: 'change'; previous: string | null; fingerprint: string | null }, signal?: AbortSignal) {
  const response = await dashboardFetch('/api/system/sentinel/update-key', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(9000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) throw new Error();
  const { fingerprint } = await response.json();
  if (fingerprint !== null && (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint))) throw new Error();
  return fingerprint as string | null;
}

export function SentinelActivation({ active, secure, portalReady = false }: { active: boolean; secure: boolean; portalReady?: boolean }) {
  const status = useQuery({
    queryKey: ['sentinel-update-key'],
    queryFn: ({ signal }) => access({ action: 'status' }, signal),
    enabled: active && secure,
    retry: 1,
    refetchOnMount: 'always',
  });
  const [pending, setPending] = useState<{ previous: string | null; fingerprint: string | null }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const enabled = !!status.data;
  const download = async () => {
    if (status.data === undefined) return;
    setMessage('');
    setBusy(true);
    try {
      const { contents, fingerprint } = await createRecoveryFile(location.origin);
      const url = URL.createObjectURL(new Blob([contents], { type: 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'Orbis Sentinel.key';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setPending({ previous: status.data, fingerprint });
    } catch {
      setMessage('Allow downloads in this browser and try again.');
    } finally {
      setBusy(false);
    }
  };
  const change = async (file?: File) => {
    if (!pending || busy || !active) return;
    setBusy(true);
    setMessage('');
    try {
      if (
        pending.fingerprint !== null &&
        (!file || file.size > 2048 || !(await confirmRecoveryFile(await file.text(), location.origin, pending.fingerprint).catch(() => false)))
      ) {
        setMessage('Choose the key you just saved.');
        return;
      }
      const recorded = await access({ action: 'change', ...pending });
      if (recorded !== pending.fingerprint) throw new Error();
      setPending(undefined);
      await status.refetch();
    } catch {
      await status.refetch();
      setPending(undefined);
      setMessage('Check recovery access and try again.');
    } finally {
      setBusy(false);
    }
  };
  if (portalReady && !enabled) return null;
  return (
    <div className="settings-recovery-summary sentinel-activation">
      <div>
        <h4>Offline update recovery</h4>
        <output aria-live="polite">
          {message ||
            (secure
              ? pending?.fingerprint === null
                ? 'Your saved key will stop working.'
                : pending
                  ? 'Choose the downloaded key to finish activation. Keep it somewhere safe.'
                  : status.isError
                    ? 'Reconnect to check your recovery key.'
                    : status.isPending
                      ? 'Checking recovery access…'
                      : enabled
                        ? 'Your key is ready. If an update stops, open this address and choose your saved key.'
                        : 'Save a key to recover interrupted updates while the dashboard is offline.'
              : 'Use a secure connection to save an offline recovery key.')}
        </output>
      </div>
      <div className="settings-recovery-actions">
        {secure ? (
          status.isError ? (
            <Button disabled={!active || status.isFetching} onClick={() => void status.refetch()}>
              Retry
            </Button>
          ) : pending ? (
            <>
              <Button
                disabled={busy}
                onClick={() => {
                  setPending(undefined);
                  setMessage('');
                }}
              >
                <span>Cancel</span>
              </Button>
              <input
                type="file"
                hidden
                ref={input}
                aria-label="Saved Sentinel key"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void change(file);
                }}
              />
              <Button
                intent="primary"
                disabled={!active || busy}
                onClick={() => (pending.fingerprint === null ? void change() : input.current?.click())}
              >
                <span>{pending.fingerprint === null ? 'Turn off' : 'Choose saved key'}</span>
              </Button>
            </>
          ) : (
            <>
              {enabled ? (
                <Button
                  variant="outline"
                  disabled={busy || !active}
                  onClick={() => {
                    setMessage('');
                    setPending({ previous: status.data ?? null, fingerprint: null });
                  }}
                >
                  <span>Turn off</span>
                </Button>
              ) : null}
              <Button variant="outline" disabled={busy || !active || status.isPending} onClick={() => void download()}>
                <span>{enabled ? 'Replace key' : 'Save recovery key'}</span>
              </Button>
            </>
          )
        ) : (
          <Button asChild variant="outline">
            <a href={secureAccessPath}>Set up secure access</a>
          </Button>
        )}
      </div>
    </div>
  );
}
