import { SentinelSelect } from './sentinel-select';
import { SentinelVersions } from './sentinel-versions';
import {
  IconAdjustmentsHorizontal,
  IconArrowLeft,
  IconArrowUp,
  IconArrowDown,
  IconArrowRight,
  IconVersions,
  IconMoon,
  IconPalette,
  IconRestore,
  IconTrash,
  IconPower,
  IconRefresh,
} from '@tabler/icons-react';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { openSuspensionScreen } from '@/lib/suspension';
import { sentinelReason, sentinelRequest } from './sentinel-access';
import { resetPhrase, submitReset } from '@/modules/system-reset/reset-api';
import { rememberResetCompletion } from '@/modules/system-reset/reset-completion';
import { ResetBlackout } from '@/modules/system-reset/reset-blackout';
import { beginResetStartup } from '@/components/startup/reset-startup';
import { markResetAccepted } from '@/components/recovery-progress/operation-status';

const startInstruction = (
  <span className="terminal-instruction">
    To start Orbis again, run <code>orbis</code> in the server terminal.
  </span>
);

const hostPowerDelay = 5;
const takeFocus = (button: HTMLButtonElement | null) => button?.focus({ preventScroll: true });
const actions = {
  suspend: {
    title: 'Suspend Orbis',
    detail:
      'Orbis pauses its dashboard and background services to free up memory. Your apps keep running. Anyone who can reach the dashboard can wake Orbis, but sign-in is still required.',
  },
  'restart-orbis': {
    title: 'Restart Orbis',
    detail: 'Restart the dashboard and background services. Apps and the server stay online. Unsaved work may be lost.',
    pending: 'Restart requested. Waiting for Orbis…',
  },
  'stop-orbis': {
    title: 'Shut down Orbis',
    detail: (
      <>
        Orbis and Sentinel will stop. Your apps keep running at their direct addresses. The server stays on, but you’ll lose browser access to Orbis.
        {startInstruction}
      </>
    ),
  },
  reset: {
    title: 'Reset Orbis',
    detail: 'Return to setup. Choose what to erase.',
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
  'reset-look': {
    title: 'Reset look',
    detail: 'Your account and the sign-in screen go back to the Orbis look. Installed themes stay, and other accounts keep theirs.',
    pending: 'Your account and the sign-in screen use the Orbis look again.',
  },
  shutdown: {
    title: 'Shut down host',
    detail: 'Turn off the server and stop every app. You will need to turn the server on again before you can use Orbis.',
  },
} as const;
const options = {
  overview: [IconAdjustmentsHorizontal, 'System status'],
  versions: [IconVersions, 'Choose an update or downgrade'],
  suspend: [IconMoon, 'Pause Orbis services and keep your apps running'],
  'restart-orbis': [IconRefresh, 'Restart only the dashboard'],
  'stop-orbis': [IconPower, 'Stop Orbis and keep your apps running'],
  reset: [IconRestore, 'Clear preferences and return to setup'],
  uninstall: [IconTrash, 'Keep apps and their data'],
  restart: [IconRefresh, 'Restart the server and all apps'],
  'reset-look': [IconPalette, 'Go back to the Orbis look'],
  shutdown: [IconPower, 'Power off the entire server'],
} as const;
type Action = keyof typeof actions;
type Selection = keyof typeof options;

const packagesActive = 'This server is installing system updates. Turning it off now can damage Linux.';

async function submit(action: Action, data: FormData, recoveryToken: string, onLock: () => void, force: boolean) {
  const confirmation = String(data.get('confirmation') ?? '')
    .trim()
    .toUpperCase();
  if (action === 'reset') {
    const accounts = data.get('accounts');
    if (accounts !== 'remove' && accounts !== 'keep' && accounts !== 'erase') return 'Choose what to erase.';
    const receipt = await submitReset(
      accounts,
      confirmation,
      accounts === 'erase'
        ? { method: 'password', password: String(data.get('password') ?? ''), totpCode: String(data.get('totpCode') ?? '') || undefined }
        : { method: 'sentinel', recoveryToken },
      AbortSignal.timeout(70_000),
    );
    rememberResetCompletion(receipt);
    markResetAccepted();
    beginResetStartup('accepted');
    window.location.assign('/');
    return;
  }
  let receipt: { state?: string; jobId?: string };
  try {
    receipt = await sentinelRequest('control', {
      action,
      recoveryToken,
      confirmation: action === 'stop-orbis' ? 'SHUT DOWN ORBIS' : action === 'uninstall' ? confirmation : undefined,
      force: force || undefined,
    });
  } catch (error) {
    const { status } = error as { status?: number };
    if (!status) throw error;
    if (status === 423) return packagesActive;
    if (status === 401 || status === 403) {
      onLock();
      return 'Unlock Sentinel again.';
    }
    return (
      sentinelReason(error) ??
      (status === 409 || status === 503
        ? 'The server is busy. Check system status before trying again.'
        : 'Check the server status before trying again.')
    );
  }
  if (receipt?.state !== (action === 'restart' || action === 'shutdown' ? 'restarting' : 'accepted') || typeof receipt.jobId !== 'string')
    throw new Error();
}

export function SentinelControls({
  overview,
  history,
  services,
  blocked,
  suspendBlocked = blocked,
  recoveryRequired,
  unavailable = 'Restart Orbis first. This action needs the dashboard.',
  token,
  onLock,
  onShutdown,
}: {
  onShutdown: (action: 'stop-orbis' | 'shutdown') => void;
  token: string;
  onLock: () => void;
  overview: ReactNode;
  history: ReactNode;
  services: ReactNode;
  blocked: boolean;
  suspendBlocked?: boolean;
  recoveryRequired: boolean;
  unavailable?: string;
}) {
  const [selected, select] = useState<Selection>('overview');
  const [sending, setSending] = useState(false);
  const [accepted, setAccepted] = useState<Exclude<Action, 'suspend' | 'stop-orbis' | 'shutdown'>>();
  const [feedback, setFeedback] = useState('');

  const workspace = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const submitted = useRef(false);
  const action = selected in actions ? (selected as Action) : null;
  const [delay, setDelay] = useState(0);
  useEffect(() => {
    if (action !== 'restart' && action !== 'shutdown') return;
    const until = performance.now() + hostPowerDelay * 1000;
    const tick = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((until - performance.now()) / 1000));
      setDelay(left);
      if (!left) window.clearInterval(tick);
    }, 250);
    return () => window.clearInterval(tick);
  }, [action]);
  const hostPower = action === 'restart' || action === 'shutdown';
  const force = hostPower && feedback === packagesActive;
  const actionBlocked =
    action === 'restart-orbis'
      ? recoveryRequired
      : action === 'suspend'
        ? suspendBlocked
        : action !== 'stop-orbis' && action !== 'reset-look' && !hostPower && blocked;
  const page = action ? 'overview' : selected;
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (!action || !dialog.current) return;
    const panel = dialog.current;
    if (panel.showModal) panel.showModal();
    else panel.setAttribute('open', '');
    if (action === 'reset') panel.querySelector<HTMLElement>('#action-title')?.focus({ preventScroll: true });
    return () => panel.close?.();
  }, [action]);
  const nav = useRef<HTMLElement>(null);
  const [resetScope, setResetScope] = useState<'keep' | 'remove' | 'erase' | null>(null);
  const phrase = action === 'uninstall' ? 'UNINSTALL ORBIS' : action === 'reset' && resetScope ? resetPhrase(resetScope) : null;
  function choose(next: Selection) {
    if (submitted.current || sending) return;
    setFeedback('');
    if (next !== selected) setResetScope(null);
    setDelay(next === 'restart' || next === 'shutdown' ? hostPowerDelay : 0);
    select(next);
  }
  function cancel() {
    if (selected === 'overview' || sending || submitted.current) return;
    dialog.current?.close?.();
    choose('overview');
    if (action && opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    else nav.current?.querySelector('button')?.focus({ preventScroll: true });
  }
  function backToControls() {
    submitted.current = false;
    setSending(false);
    setAccepted(undefined);
    select('overview');
  }
  useEffect(() => {
    if (accepted !== 'restart' && accepted !== 'restart-orbis') return;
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
    if (!action || delay || actionBlocked || submitted.current) return;
    submitted.current = true;
    setFeedback('');
    setSending(true);
    const data = new FormData(event.currentTarget);
    const phraseInput = event.currentTarget.elements.namedItem('confirmation');
    if (phraseInput instanceof HTMLInputElement) phraseInput.value = '';
    for (const name of ['password', 'totpCode']) {
      const field = event.currentTarget.elements.namedItem(name);
      if (field instanceof HTMLInputElement) field.value = '';
    }
    try {
      const problem = await submit(action, data, token, onLock, force);
      if (!problem) {
        if (action === 'suspend') return openSuspensionScreen();
        if (action === 'stop-orbis' || action === 'shutdown') {
          onShutdown(action);
          onLock();
          return;
        }
        if (action !== 'reset') setAccepted(action);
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
    if (page !== 'overview' && !nav.current?.contains(document.activeElement)) workspace.current?.focus({ preventScroll: true });
  }, [page]);
  useEffect(() => {
    function keys(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || sending || accepted) return;
      if (event.target instanceof Element && event.target.closest('[role="menu"]')) return;
      if (event.key === 'Escape' && selected !== 'overview') {
        event.preventDefault();
        cancel();
        return;
      }
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      const top = event.key === 'ArrowUp';
      const vertical = top || event.key === 'ArrowDown';
      if (event.target instanceof Element && event.target.closest('input,select,textarea,[contenteditable="true"],[role="listbox"]')) {
        return;
      }
      event.preventDefault();
      const list = nav.current;
      const area = workspace.current;
      if (!list || !area) return;
      const available = (region: Element | null) =>
        Array.from(
          region?.querySelectorAll<HTMLElement>(
            'button:not(:disabled),a[href],input:not(:disabled),select:not([aria-hidden="true"]):not(:disabled),summary',
          ) ?? [],
        );
      const tabs = available(list);
      const current = document.activeElement as HTMLElement;
      const controls = available(dialog.current ?? area);
      const index = controls.indexOf(current);
      const columns = page === 'overview' && !action && current.closest('.action-pair') ? 2 : 1;
      const delta = top || event.key === 'ArrowLeft' ? -1 : 1;
      const tab = tabs.find((button) => button.hasAttribute('aria-current'));
      const sideNav = getComputedStyle(list).flexDirection !== 'row';
      let next: HTMLElement | undefined;
      if (!action && index < 0) {
        const position = tabs.indexOf(list.contains(current) ? current : (tab ?? current));
        const moveTab = sideNav ? vertical : !vertical;
        next = moveTab ? tabs[(position + delta + tabs.length) % tabs.length] : delta < 0 ? controls.at(-1) : controls[0];
      } else {
        next = controls[index + delta * (vertical ? columns : 1)];
        if (sideNav && !action && event.key === 'ArrowLeft' && current === current.closest('.action-pair')?.firstElementChild) next = tab;
        if (!next) next = action ? (delta === 1 ? controls[0] : controls.at(-1)) : tab;
      }
      if (!next) return;
      next.focus({ preventScroll: true });
      // Only navigation destinations follow focus. Power controls always require activation.
      if (list.contains(next) && next !== tab) next.click();
      const viewport = list.contains(next) ? list : (dialog.current ?? area);
      const box = next.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      if (box.left < bounds.left + 5) viewport.scrollLeft += box.left - bounds.left - 5;
      else if (box.right > bounds.right - 5) viewport.scrollLeft += box.right - bounds.right + 5;
      if (box.top < bounds.top + 5) viewport.scrollTop += box.top - bounds.top - 5;
      else if (box.bottom > bounds.bottom - 5) viewport.scrollTop += box.bottom - bounds.bottom + 5;
    }
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  });
  const item = (id: Selection, label: string) => {
    const [Icon, hint] = options[id];
    const shortLabel = id === 'versions' ? 'Versions' : id === 'uninstall' ? 'Uninstall' : null;
    return (
      <button
        type="button"
        key={id}
        className={id === 'shutdown' || id === 'stop-orbis' ? 'power-off' : undefined}
        aria-label={shortLabel ? label : undefined}
        aria-current={page === id ? 'page' : undefined}
        disabled={sending}
        onClick={(event) => {
          opener.current = event.currentTarget;
          choose(id);
        }}
      >
        <Icon size={22} stroke={1.65} aria-hidden="true" />
        <span>
          {shortLabel ? (
            <>
              <strong className="full-name">{label}</strong>
              <strong className="compact-name" aria-hidden="true">
                {shortLabel}
              </strong>
            </>
          ) : (
            <strong>{label}</strong>
          )}
          <small className="sr">{hint}</small>
        </span>
      </button>
    );
  };
  if (accepted)
    return (
      <section className="receipt">
        <h2>{actions[accepted].title}</h2>
        <output>{actions[accepted].pending}</output>
        {accepted === 'reset-look' ? (
          <div className="return-actions">
            <button type="button" ref={takeFocus} onClick={backToControls}>
              Back to controls
            </button>
          </div>
        ) : null}
      </section>
    );
  const navigation = (
    <nav className="commands" ref={nav} aria-label="Recovery controls">
      {item('overview', 'Controls')}
      {item('versions', 'Switch version')}
    </nav>
  );
  return (
    <fieldset className="firmware" aria-label="Recovery console">
      {sending && action === 'reset' ? <ResetBlackout /> : null}
      {navigation}
      <aside className="system-versions" aria-label="Service status">
        {services}
      </aside>
      <div className="workspace" key={page} tabIndex={-1} ref={workspace}>
        {page === 'overview' ? (
          <section id="overview" className="dashboard" aria-label="System controls">
            {actionBlocked && action && recoveryRequired ? null : overview}
            <section>
              <h2>Orbis power</h2>
              <div className="action-pair dashboard-power">
                {item('suspend', actions.suspend.title)}
                {item('stop-orbis', actions['stop-orbis'].title)}
                {item('restart-orbis', actions['restart-orbis'].title)}
              </div>
            </section>
            <section>
              <h2>Host power</h2>
              <p>Affects this server and all its apps.</p>
              <div className="action-pair">
                {item('restart', actions.restart.title)}
                {item('shutdown', actions.shutdown.title)}
              </div>
            </section>
            <section>
              <h2>Maintenance</h2>
              <p>Change or remove this installation.</p>
              <div className="action-pair maintenance">
                {item('reset', actions.reset.title)}
                {item('uninstall', actions.uninstall.title)}
                {item('reset-look', actions['reset-look'].title)}
              </div>
            </section>
          </section>
        ) : selected === 'versions' ? (
          <>
            {recoveryRequired ? overview : null}
            <SentinelVersions token={token} blocked={blocked} onSubmitting={setSending} />
            {history}
          </>
        ) : null}
        {action ? (
          <dialog
            ref={dialog}
            aria-labelledby="action-title"
            onCancel={(event) => {
              event.preventDefault();
              cancel();
            }}
          >
            <form onSubmit={confirm} className="control-review">
              <h2 id="action-title" tabIndex={-1}>
                {actions[action].title}
              </h2>
              <p>{actions[action].detail}</p>
              {actionBlocked ? (
                recoveryRequired ? (
                  overview
                ) : (
                  <output>{unavailable}</output>
                )
              ) : (
                <>
                  {action === 'reset' ? (
                    <SentinelSelect
                      label="Reset options"
                      name="accounts"
                      placeholder="Choose a reset option"
                      value={resetScope ?? ''}
                      options={[
                        { value: 'erase', label: 'Erase data' },
                        { value: 'keep', label: 'Keep all accounts' },
                        { value: 'remove', label: 'Remove all accounts' },
                      ]}
                      onValueChange={(value) => setResetScope(value === 'keep' || value === 'remove' || value === 'erase' ? value : null)}
                    />
                  ) : null}
                  {action === 'reset' && resetScope === 'erase' ? (
                    <>
                      <p role="alert">
                        Erase all accounts, settings, Orbis-managed Docker apps and their data. Backups and independent Docker apps stay in place.
                        This cannot be undone.
                      </p>
                      <label>
                        Current account password
                        <input type="password" name="password" autoComplete="current-password" required maxLength={1024} />
                      </label>
                      <label>
                        Authentication code if enabled
                        <input name="totpCode" inputMode="numeric" pattern="[0-9]{6}" autoComplete="one-time-code" maxLength={6} />
                      </label>
                    </>
                  ) : null}
                  {phrase ? (
                    <label>
                      Type {phrase} to confirm
                      <input key={phrase} name="confirmation" autoComplete="off" required pattern={phrase} />
                    </label>
                  ) : null}
                </>
              )}
              {feedback ? <output>{feedback}</output> : null}
              <div className="return-actions">
                <button type="button" className="quiet" disabled={sending} onClick={cancel}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className={action === 'shutdown' || action === 'stop-orbis' ? 'power-off' : undefined}
                  disabled={delay > 0 || actionBlocked || sending || (action === 'reset' && !resetScope)}
                >
                  {sending
                    ? 'Confirming…'
                    : delay
                      ? `Wait ${delay}s`
                      : action === 'reset' && resetScope === 'erase'
                        ? 'Erase data'
                        : force
                          ? action === 'restart'
                            ? 'Restart anyway'
                            : 'Shut down anyway'
                          : actions[action].title}
                </button>
              </div>
            </form>
          </dialog>
        ) : null}
      </div>
      <footer className="shortcuts">
        <span>
          <kbd className="arrow-key">
            <IconArrowLeft aria-hidden="true" size="1rem" />
            <span className="sr">Left arrow</span>
          </kbd>
          <kbd className="arrow-key">
            <IconArrowUp aria-hidden="true" size="1rem" />
            <span className="sr">Up arrow</span>
          </kbd>
          <kbd className="arrow-key">
            <IconArrowDown aria-hidden="true" size="1rem" />
            <span className="sr">Down arrow</span>
          </kbd>
          <kbd className="arrow-key">
            <IconArrowRight aria-hidden="true" size="1rem" />
            <span className="sr">Right arrow</span>
          </kbd>{' '}
          Move
        </span>
        <span>
          <kbd>Enter</kbd> Select
        </span>
        <span>
          <kbd>Esc</kbd> Back
        </span>
      </footer>
    </fieldset>
  );
}
