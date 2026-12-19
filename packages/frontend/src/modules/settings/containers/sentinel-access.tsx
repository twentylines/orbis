import { DockerPower, dockerAppsKey } from '@/modules/app/components/docker-apps/docker-power';
import type { DockerApp, DockerApps } from '@runtipi/common/schemas';
import { IconLock } from '@tabler/icons-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { dashboardFetch } from '@/lib/dashboard-session-transport';

export type RecoveryGrant = { recoveryToken: string; expires: number };
export type ShutdownSettings = {
  apps: { urn: string; running: boolean }[];
  keepRunning: string[];
  stopDocker?: { powerKey: string; name: string }[];
};

export async function sentinelRequest<T>(
  operation: 'unlock' | 'lock' | 'settings' | 'session' | 'control',
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  const response = await dashboardFetch(`/api/system-reset/${operation}`, {
    keepalive: operation === 'lock',
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) {
    const error = operation === 'unlock' && body && response.status === 400 ? await response.json().catch(() => null) : null;
    throw Object.assign(new Error('Sentinel access unavailable'), {
      status: response.status,
      invalidCode: error?.message === 'AUTH_ERROR_TOTP_INVALID_CODE',
    });
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

export function SentinelUnlock({ onUnlock }: { onUnlock: (value: RecoveryGrant) => void }) {
  const requirements = useQuery({
    queryKey: ['sentinel-unlock'],
    queryFn: ({ signal }) => sentinelRequest<{ requiresTotp: boolean }>('unlock', undefined, signal),
    retry: false,
    gcTime: 0,
  });
  const [message, setMessage] = useState('');
  const [invalid, setInvalid] = useState<'password' | 'code'>();
  const [pending, setPending] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (controller.current || pending || !requirements.data) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const current = new AbortController();
    controller.current = current;
    setPending(true);
    setMessage('');
    setInvalid(undefined);
    form.reset();
    try {
      const start = Date.now();
      const { recoveryToken, lifetime } = await sentinelRequest<{ recoveryToken: string; lifetime: number }>(
        'unlock',
        { password: data.get('password'), totpCode: data.get('code') || undefined },
        current.signal,
      );
      if (!/^[a-f0-9]{64}$/.test(recoveryToken) || !Number.isSafeInteger(lifetime) || lifetime <= 0 || lifetime > 600000) throw new Error();
      if (!current.signal.aborted) onUnlock({ recoveryToken, expires: start + lifetime });
    } catch (error) {
      if (current.signal.aborted) return;
      const { status, invalidCode } = error as { status?: number; invalidCode?: boolean };
      if (status === 400) {
        setInvalid(invalidCode && requirements.data.requiresTotp ? 'code' : 'password');
      } else {
        setMessage(status === 429 ? 'Wait a minute before trying again.' : 'Unlock is unavailable. Try again in a moment.');
      }
      void requirements.refetch();
    } finally {
      controller.current = null;
      setPending(false);
    }
  }
  return (
    <div className="unlock-stage">
      <form className="unlock-panel" onSubmit={unlock}>
        <h1>Unlock Sentinel</h1>
        <p>Enter your Orbis password to access recovery.</p>
        <label className="password">
          <IconLock aria-hidden="true" size={20} />
          <input
            type="password"
            name="password"
            aria-invalid={invalid === 'password'}
            onChange={() => invalid === 'password' && setInvalid(undefined)}
            aria-label="Orbis password"
            placeholder="Orbis password"
            required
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
      </form>
    </div>
  );
}

export function useShutdownSettings(recoveryToken: string, enabled: boolean) {
  return useQuery({
    queryKey: ['sentinel-shutdown'],
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => sentinelRequest<ShutdownSettings>('settings', { recoveryToken }, signal),
  });
}
export const appLabel = (urn: string) =>
  urn
    .split(':')[0]
    ?.replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (l) => l.toUpperCase())
    .replace(/^Adguard\b/i, 'AdGuard')
    .replace(/^Librespeed\b/i, 'LibreSpeed');

// Docker apps have a separate opt-in policy. They are never managed app exceptions.
function dockerStatus({ containers, running }: DockerApp) {
  if (containers.some((item) => item.state === 'restarting')) return 'Restarting';
  if (containers.some((item) => item.state === 'paused')) return 'Paused';
  return running ? (running === containers.length ? 'Running' : 'Partly running') : 'Stopped';
}

function IndependentApps({
  saved,
  saving,
  busy,
  change,
}: {
  saved: ShutdownSettings['stopDocker'];
  saving?: string;
  busy: boolean;
  change: (powerKey: string, id?: string) => void;
}) {
  const inventory = useQuery({
    queryKey: dockerAppsKey,
    gcTime: 0,
    retry: false,
    refetchInterval: 30000,
    queryFn: async ({ signal }) => {
      const response = await dashboardFetch('/api/docker-apps', { cache: 'no-store', signal });
      if (!response.ok) throw new Error('Docker inventory unavailable');
      return response.json() as Promise<DockerApps>;
    },
    select: (data) => data.apps.filter((app) => app.source === 'docker' && !app.name.startsWith('orbis-retained-')),
  });
  if (inventory.isError)
    return (
      <button type="button" className="quiet" onClick={() => void inventory.refetch()}>
        Refresh Docker apps
      </button>
    );
  if (!inventory.data || (!inventory.data.length && !saved?.length)) return null;
  const selected = new Set(saved?.map((choice) => choice.powerKey));
  const available = new Set(inventory.data.map((app) => app.powerKey));
  return (
    <section className="independent-apps">
      <h3>Other Docker apps</h3>
      <p>
        {saved
          ? 'Apps run independently by default. Selected apps stop and resume with Orbis only if they were running.'
          : 'Shutting down Orbis leaves these apps as they are.'}
      </p>
      <ul>
        {inventory.data.map((app) => {
          const key = app.powerKey;
          const status = dockerStatus(app);
          return (
            <li key={app.id}>
              <div className="docker-status">
                <strong>{app.name}</strong>
                <small data-online={status === 'Running'}>{status}</small>
              </div>
              {key && saved ? (
                <div className="exceptions">
                  <label>
                    <span>Stop with Orbis</span>
                    <input
                      type="checkbox"
                      role="switch"
                      aria-label={`Stop ${app.name} with Orbis`}
                      aria-busy={saving === key}
                      aria-checked={selected.has(key)}
                      checked={selected.has(key)}
                      aria-disabled={busy}
                      onChange={(e) => change(key, e.target.checked ? app.id : undefined)}
                    />
                  </label>
                </div>
              ) : null}
              {key ? <DockerPower key={key} app={app} disabled={busy} /> : null}
            </li>
          );
        })}
        {saved
          ?.filter((item) => !available.has(item.powerKey))
          .map((item) => (
            <li key={item.powerKey}>
              <div className="docker-status">
                <strong>{item.name}</strong>
                <small>Previous installation</small>
              </div>
              <button className="quiet" type="button" disabled={busy} onClick={() => change(item.powerKey)}>
                Forget rule
              </button>
            </li>
          ))}
      </ul>
    </section>
  );
}

export function SentinelSettings({ token, onLock, onSubmitting }: { token: string; onLock: () => void; onSubmitting: (value: boolean) => void }) {
  const settings = useShutdownSettings(token, true);
  const client = useQueryClient();
  const [edit, setEdit] = useState<string[]>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [filter, setFilter] = useState('');
  const data = settings.data;
  const selected = edit ?? data?.keepRunning ?? [];
  const apps = data
    ? [...data.apps, ...data.keepRunning.filter((urn) => !data.apps.some((app) => app.urn === urn)).map((urn) => ({ urn, running: false }))].sort(
        (a, b) => a.urn.localeCompare(b.urn),
      )
    : [];
  const names = new Map<string, number>();
  for (const { urn } of apps) {
    const name = appLabel(urn) ?? urn;
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const query = filter.trim().toLowerCase();
  const visible = apps.filter(({ urn }) => urn.toLowerCase().includes(query) || appLabel(urn)?.toLowerCase().includes(query));
  const [savingKey, setSavingKey] = useState<string>();
  const [dockerFeedback, setDockerFeedback] = useState('');
  async function changeDocker(powerKey: string, id?: string) {
    if (busy) return;
    setBusy(true);
    onSubmitting(true);
    setDockerFeedback('');
    setSavingKey(powerKey);
    try {
      const saved = await sentinelRequest<ShutdownSettings>('settings', { recoveryToken: token, docker: { powerKey, id, stop: !!id } });
      client.setQueryData(['sentinel-shutdown'], saved);
    } catch (error) {
      if ((error as { status?: number }).status === 401) onLock();
      else {
        setDockerFeedback('Couldn’t change the shutdown setting. Check the app and try again.');
        void client.invalidateQueries({ queryKey: dockerAppsKey });
        void settings.refetch();
      }
    } finally {
      setSavingKey(undefined);
      setBusy(false);
      onSubmitting(false);
    }
  }
  async function save() {
    if (busy || !edit) return;
    setBusy(true);
    onSubmitting(true);
    try {
      const saved = await sentinelRequest<ShutdownSettings>('settings', { recoveryToken: token, keepRunning: edit });
      client.setQueryData(['sentinel-shutdown'], saved);
      setEdit(undefined);
      setFeedback('Settings saved.');
    } catch (error) {
      if ((error as { status?: number }).status === 401) onLock();
      else setFeedback('Couldn’t save the changes. Refresh the app list and try again.');
    } finally {
      setBusy(false);
      onSubmitting(false);
    }
  }
  return (
    <section className="control-review settings">
      <h2>Sentinel settings</h2>
      <div>
        <h3>Keep apps running</h3>
        <p>Choose which apps stay on when Orbis shuts down. Turning off the host stops all apps.</p>
      </div>
      {settings.isError ? (
        <button type="button" className="quiet" onClick={() => void settings.refetch()}>
          Refresh app list
        </button>
      ) : data ? (
        apps.length ? (
          <>
            {apps.length > 5 ? (
              <input
                type="search"
                placeholder="Find a managed app"
                aria-label="Find a managed app"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            ) : null}
            <div className="exceptions">
              {visible.map(({ urn, running }) => (
                <label key={urn}>
                  <span>
                    <strong>{appLabel(urn)}</strong>
                    <small data-online={running}>
                      {(names.get(appLabel(urn) ?? urn) ?? 0) > 1 ? `${urn.split(':').slice(1).join(':')} · ` : ''}
                      {running ? 'Running' : 'Stopped'}
                    </small>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-checked={selected.includes(urn)}
                    checked={selected.includes(urn)}
                    disabled={busy}
                    onChange={(e) => {
                      setFeedback('');
                      setEdit(e.target.checked ? [...selected, urn] : selected.filter((key) => key !== urn));
                    }}
                  />
                </label>
              ))}
              {visible.length ? null : <p>No matching apps.</p>}
            </div>
            <p className="exception-note">Stopped apps stay off. The Orbis proxy also stops, so use the app’s direct address.</p>
            <div className="return-actions">
              <output>{feedback || `${selected.length} selected`}</output>
              <button type="button" disabled={busy || !edit} onClick={() => void save()}>
                {busy ? 'Saving…' : 'Save changes'}
              </button>
            </div>
          </>
        ) : (
          <p>No managed apps installed.</p>
        )
      ) : (
        <output>Reading managed apps…</output>
      )}
      <IndependentApps saving={savingKey} saved={data?.stopDocker} busy={busy} change={changeDocker} />
      {dockerFeedback ? <output role="alert">{dockerFeedback}</output> : null}
    </section>
  );
}
