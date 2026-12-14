import { SentinelVersions } from './sentinel-versions';
import { IconVersions, IconKey, IconPlayerPause, IconRestore, IconTrash, IconPower, IconRefresh } from '@tabler/icons-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { submitReset } from '@/modules/system-reset/reset-api';
import { rememberResetCompletion } from '@/modules/system-reset/reset-completion';
import { markResetAccepted } from '@/components/recovery-progress/operation-status';

const startInstruction = (
  <span className="terminal-instruction">
    To start Orbis again, run <code>orbis</code> in the server terminal.
  </span>
);

const actions = {
  suspend: {
    title: 'Suspend Orbis',
    detail:
      'Orbis pauses its dashboard and background services to free up memory. Your apps keep running. Anyone who can reach the dashboard can wake Orbis, but sign-in is still required.',
    pending: 'Opening the suspended screen…',
  },
  'stop-orbis': {
    title: 'Shut down Orbis',
    detail: (
      <>
        Orbis, Sentinel and all apps managed by Orbis will stop. The server stays on, but you’ll lose browser access to Orbis.
        {startInstruction}
      </>
    ),
    pending: <>Shutting down Orbis. {startInstruction}</>,
  },
  reset: {
    title: 'Reset Orbis',
    detail: 'Return to setup and erase preferences, saved links and update settings. Installed apps and their data stay in place.',
    pending: 'Returning to setup…',
  },
  uninstall: {
    title: 'Uninstall dashboard',
    detail:
      'Remove the Orbis dashboard container. Reinstallation is required to use it again. Apps, mounted data, the database, proxy, Host and Sentinel stay on this server.',
    pending: 'Removal requested. This page will disconnect when the dashboard stops.',
  },
  restart: {
    title: 'Restart host',
    detail: 'Restart this server and interrupt every running app. Save your work first. Orbis will reconnect when the server returns.',
    pending: 'Restart requested. Waiting for the server to return…',
  },
  shutdown: {
    title: 'Shut down host',
    detail: 'Turn off the server and stop every app. You will need to turn the server on again before you can use Orbis.',
    pending: 'Shutdown requested. Once the server is off, turn it on again to reconnect.',
  },
} as const;
const options = {
  versions: [IconVersions, 'Choose an update or downgrade'],
  suspend: [IconPlayerPause, 'Pause Orbis services and keep your apps running'],
  'stop-orbis': [IconPower, 'Stop Orbis and all the apps it manages'],
  reset: [IconRestore, 'Clear preferences and return to setup'],
  uninstall: [IconTrash, 'Keep apps and their data'],
  restart: [IconRefresh, 'Restart the server and all apps'],
  shutdown: [IconPower, 'Power off the entire server'],
  key: [IconKey, 'Manage offline recovery'],
} as const;
type Action = keyof typeof actions;
type Selection = keyof typeof options | 'overview';

async function submit(action: Action, data: FormData) {
  const password = String(data.get('password') ?? '');
  const totpCode = String(data.get('code') ?? '').trim() || undefined;
  const confirmation = String(data.get('confirmation') ?? '')
    .trim()
    .toUpperCase();
  const signal = AbortSignal.timeout(70_000);
  if (action === 'reset') {
    const receipt = await submitReset(
      data.get('accounts') === 'remove' ? 'remove' : 'keep',
      confirmation,
      { method: 'password', password, totpCode },
      signal,
    );
    rememberResetCompletion(receipt);
    markResetAccepted();
    window.location.assign('/');
    return;
  }
  const response = await dashboardFetch('/api/system-reset/control', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, password, totpCode, confirmation: action === 'uninstall' || action === 'stop-orbis' ? confirmation : undefined }),
  });
  if (!response.ok) {
    if (response.status === 429) return 'Wait a minute before trying again.';
    if (response.status === 409 || response.status === 503) return 'The server is busy. Check the overview before trying again.';
    if (response.status === 400 || response.status === 401 || response.status === 403)
      return 'Check your password and verification code, then try again.';
    return 'Check the server status before trying again.';
  }
  const receipt = await response.json();
  if (
    receipt?.state !== (action === 'suspend' || action === 'stop-orbis' || action === 'uninstall' ? 'accepted' : 'restarting') ||
    typeof receipt.jobId !== 'string'
  )
    throw new Error();
}

export function SentinelControls({ overview, access, blocked }: { overview: ReactNode; access: ReactNode; blocked: boolean }) {
  const [selected, select] = useState<Selection>('overview');
  const [sending, setSending] = useState(false);
  const [accepted, setAccepted] = useState<Action>();
  const [feedback, setFeedback] = useState('');

  const workspace = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const submitted = useRef(false);
  const action = selected === 'overview' || selected === 'key' || selected === 'versions' ? null : selected;
  const phrase = action === 'stop-orbis' ? 'SHUT DOWN ORBIS' : action === 'uninstall' ? 'UNINSTALL ORBIS' : action === 'reset' ? 'RESET ORBIS' : null;
  function choose(next: Selection) {
    if (submitted.current) return;
    setFeedback('');
    select(next);
  }
  function cancel() {
    if (selected === 'overview') return;
    choose('overview');
    if (opener.current?.isConnected) opener.current.focus();
    else requestAnimationFrame(() => workspace.current?.querySelector<HTMLButtonElement>('.commands button')?.focus());
  }
  useEffect(() => {
    if (accepted === 'suspend') {
      window.location.replace('/');
      return;
    }
    if (!accepted || accepted === 'stop-orbis' || accepted === 'reset' || accepted === 'uninstall' || accepted === 'shutdown') return;
    const controller = new AbortController();
    const poll = window.setInterval(async () => {
      try {
        const response = await dashboardFetch('/api/host-updates/status', {
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]),
        });
        if (response.ok && (await response.json()).coreHealth === 'healthy' && !controller.signal.aborted) window.location.reload();
      } catch {
        /* The dashboard goes offline during this operation. */
      }
    }, 5000);
    return () => {
      clearInterval(poll);
      controller.abort();
    };
  }, [accepted]);
  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action || blocked || submitted.current) return;
    submitted.current = true;
    setSending(true);
    const data = new FormData(event.currentTarget);
    event.currentTarget.reset();
    try {
      const problem = await submit(action, data);
      if (!problem) {
        setAccepted(action);
        return;
      }
      setFeedback(problem);
    } catch {
      setFeedback('Could not confirm the request. Check the server before trying again.');
    }
    submitted.current = false;
    setSending(false);
  }
  useEffect(() => {
    if (selected !== 'overview') workspace.current?.focus();
  }, [selected]);
  const item = (id: Exclude<Selection, 'overview'>, label: string) => {
    const [Icon, hint] = options[id];
    return (
      <button
        type="button"
        key={id}
        aria-current={selected === id ? 'page' : undefined}
        disabled={sending}
        onClick={(event) => {
          opener.current = event.currentTarget;
          choose(id);
        }}
      >
        <Icon size={22} stroke={1.65} aria-hidden="true" />
        <span>
          <strong>{label}</strong>
          <small>{hint}</small>
        </span>
      </button>
    );
  };
  if (accepted)
    return (
      <section className="receipt">
        <h2>{actions[accepted].title}</h2>
        <output>{actions[accepted].pending}</output>
      </section>
    );
  return (
    <fieldset
      className="firmware"
      aria-label="Recovery console"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !sending) cancel();
      }}
    >
      <div className="page-heading">
        <h1>Recovery</h1>
        <div className="shortcuts">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> Move
          </span>
          <span>
            <kbd>Enter</kbd> Select
          </span>
          <span>
            <kbd>Esc</kbd> Back
          </span>
        </div>
      </div>
      <nav
        aria-label="Recovery controls"
        onKeyDown={(event) => {
          if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
          const items = Array.from(event.currentTarget.querySelectorAll('button'));
          const pos = items.indexOf(event.target as HTMLButtonElement);
          event.preventDefault();
          items[(pos + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]?.focus();
        }}
      >
        <section>
          <h2>Orbis controls</h2>
          <div className="commands">
            {item('versions', 'Orbis versions')}
            {item('suspend', actions.suspend.title)}
            {item('stop-orbis', actions['stop-orbis'].title)}
            {item('reset', actions.reset.title)}
            {item('uninstall', actions.uninstall.title)}
          </div>
        </section>
        <section>
          <h2>Host power</h2>
          <div className="commands power">
            {item('restart', actions.restart.title)}
            {item('shutdown', actions.shutdown.title)}
          </div>
        </section>
      </nav>
      <div className="workspace" key={selected} tabIndex={-1} ref={workspace}>
        {selected === 'overview' ? (
          <>
            {overview}
            <div className="commands">{item('key', 'Recovery key')}</div>
          </>
        ) : selected === 'versions' ? (
          <SentinelVersions blocked={blocked} onBack={cancel} onSubmitting={setSending} />
        ) : selected === 'key' ? (
          <>
            <h2>Recovery key</h2>
            {access}
            <button className="quiet back" type="button" onClick={cancel}>
              Back to overview
            </button>
          </>
        ) : action ? (
          <form onSubmit={confirm} className="control-review">
            <h2>{actions[action].title}</h2>
            <p>{actions[action].detail}</p>
            {blocked ? (
              <output>Finish the current operation before continuing.</output>
            ) : (
              <>
                {action === 'reset' ? (
                  <label>
                    Sign-in accounts
                    <select name="accounts" required defaultValue="">
                      <option value="" disabled>
                        Choose what to keep
                      </option>
                      <option value="keep">Keep all accounts</option>
                      <option value="remove">Remove all accounts</option>
                    </select>
                  </label>
                ) : null}
                {phrase ? (
                  <label>
                    Type {phrase} to confirm
                    <input name="confirmation" autoComplete="off" required pattern={phrase} />
                  </label>
                ) : null}
                <div className="credentials">
                  <label>
                    Operator password
                    <input type="password" name="password" required maxLength={1024} autoComplete="current-password" />
                  </label>
                  <label>
                    Two-factor code, if enabled
                    <input type="text" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} />
                  </label>
                </div>
              </>
            )}
            {feedback ? <output>{feedback}</output> : null}
            <div className="return-actions">
              <button type="button" className="quiet" disabled={sending} onClick={cancel}>
                Cancel
              </button>
              <button type="submit" disabled={blocked || sending}>
                {sending ? 'Confirming…' : actions[action].title}
              </button>
            </div>
          </form>
        ) : null}
      </div>
    </fieldset>
  );
}
