import { AppPicture } from '@/components/app-logo/app-logo';
import { WorkProgress } from '@/components/progress-number/work-progress';
import { IconAlertTriangle, IconCheck, IconChevronDown, IconFile } from '@tabler/icons-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { animateConfirmationSurface } from '@/components/ui/Dialog/confirmation-morph';
import { Input } from '@/components/ui/Input';
import { Switch } from '@/components/ui/Switch/Switch';
import type { HistoryCheck } from '../history/history-api';
import type { AccountProblem } from '../system-backups/backup-account-fields';
import type { BackupCredentials } from '../system-backups/backup-api';
import { canClose, needsUnsafe, replacedApps, safetyOf, targetsOf } from './lane-model';
import { baseName, dayLabelLower, list, size, time } from './lane-words';
import type { MemoryLaneController } from './use-memory-lane';

/** Closed until somebody wants to know more. */
export function Fold({ label, children }: { label: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="ml-fold">
      <button type="button" className="ml-fold-button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {label}
        <IconChevronDown size={14} aria-hidden="true" />
      </button>
      <div id={id} hidden={!open}>
        {children}
      </div>
    </div>
  );
}

export function NotIncluded({ notes }: { notes: readonly string[] }) {
  return notes.length ? (
    <Fold
      label={
        <>
          Not included · <span className="ml-num">{notes.length}</span>
        </>
      }
    >
      <Notes notes={notes} />
    </Fold>
  ) : null;
}

const Notes = ({ notes }: { notes: readonly string[] }) => (
  <ul className="ml-notes">
    {notes.map((note) => (
      <li key={note}>{note}</li>
    ))}
  </ul>
);

export function proofOf(form: FormData): BackupCredentials | undefined {
  const password = form.get('password');
  const code = form.get('totpCode');
  if (typeof password !== 'string' || !password) return undefined;
  return { password, ...(typeof code === 'string' && code ? { totpCode: code } : {}) };
}

export function Proof({ code, account }: { code: boolean; account: AccountProblem | null }) {
  return (
    <div className="ml-proof">
      <Input
        name="password"
        label="Your account password"
        type="password"
        autoComplete="current-password"
        maxLength={1024}
        error={account?.field === 'password' ? account.message : undefined}
      />
      {code ? (
        <Input
          name="totpCode"
          label="Authentication code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
          error={account?.field === 'totp' ? account.message : undefined}
        />
      ) : null}
    </div>
  );
}

function Problem({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <p className={`ml-problem ${className}`} role="alert">
      <IconAlertTriangle size={16} aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

function Details({ check }: { check: HistoryCheck }) {
  const { notes } = safetyOf(check);
  return (
    <Fold label="Details">
      <dl className="ml-check">
        <div>
          <dt>Size</dt>
          <dd className="ml-num">{size(check.bytes)}</dd>
        </div>
        <div>
          <dt>Saved with</dt>
          <dd>
            Orbis <span className="ml-num">{check.version}</span>
            {check.version === check.installedVersion ? '' : `, now ${check.installedVersion}`}
          </dd>
        </div>
        {notes.length ? (
          <div>
            <dt>Not included</dt>
            <dd>
              <Notes notes={notes} />
            </dd>
          </div>
        ) : null}
      </dl>
    </Fold>
  );
}

/** The button that asked becomes the popup, and the popup becomes the button again. */
function useGrowth(phone: boolean, themed: boolean) {
  const form = useRef<HTMLFormElement>(null);
  const [style, setStyle] = useState<CSSProperties>();
  const paint = useRef<ReturnType<typeof animateConfirmationSurface>>(undefined);
  useLayoutEffect(() => {
    const element = form.current;
    const button = [...(element?.closest('.ml')?.querySelectorAll<HTMLElement>('[data-ml-ask]') ?? [])].filter((one) => one.offsetParent).at(-1);
    if (!element || !button) return;
    const put = () => {
      const rect = button.getBoundingClientRect();
      const bottom = Math.max(12, window.innerHeight - (themed ? rect.top - 12 : rect.bottom));
      const place = {
        ...(phone ? {} : { right: Math.max(12, window.innerWidth - rect.right), bottom }),
        maxHeight: window.innerHeight - (phone ? 24 : bottom + 12),
        transformOrigin: `calc(100% - ${rect.width / 2}px) 100%`,
      };
      setStyle(place);
      Object.assign(element.style, {
        ...Object.fromEntries(Object.entries(place).map(([key, value]) => [key, typeof value === 'number' ? `${value}px` : value])),
      });
      paint.current?.sync();
    };
    put();
    if (
      !themed &&
      !element.closest('.ml[data-reduced]') &&
      document.documentElement.dataset.orbisEffects !== 'low' &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      paint.current = animateConfirmationSurface(element, button, { tall: true });
    const observer = new ResizeObserver(() => paint.current?.sync());
    observer.observe(element);
    window.addEventListener('resize', put);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', put);
      paint.current?.dispose();
      paint.current = undefined;
    };
  }, [phone, themed]);
  return { form, style };
}

/** Says in one breath what a restore replaces, and starts it. */
export function RestorePopup({ lane, phone, themed, closing }: { lane: MemoryLaneController; phone: boolean; themed: boolean; closing: boolean }) {
  const state = lane.sheet;
  const { source } = lane;
  const [choosing, setChoosing] = useState(false);
  const { form, style } = useGrowth(phone, themed);
  const stop = lane.current;
  const step = state?.step;
  // A check that ran out is made again. After a moment was added the person decides, because time went by.
  const again = step === 'what' || (state?.step === 'expired' && !state.added);
  useEffect(() => {
    if (again && !closing) void lane.runCheck();
  }, [again, closing, lane.runCheck]);
  if (!state || stop.kind !== 'moment') return null;
  const { moment } = stop;
  const targets = targetsOf(stop, lane.scope, Boolean(source.server));
  const whole = state.target.app === null;
  const name = state.target.app ? source.appName(state.target.app) : 'this server';
  const item = state.target.path ? baseName(state.target.path) : null;
  const subject = item ?? name;
  const { account, restore } = lane;
  const check = 'check' in state && state.step !== 'expired' ? state.check : null;
  const when = `${dayLabelLower(moment.at)} at ${time(moment.at)}`;
  const gone = check?.gone ?? [];
  const parts = check && whole ? replacedApps(check) : null;
  const warning = check ? safetyOf(check).warning : null;
  const proof = source.proof.restore;
  const retry = state.step === 'refused' && source.operator && state.check !== null && state.check.until > Date.now();
  const armed = step === 'ready' || retry;
  const busy = step === 'what' || step === 'checking' || step === 'adding' || step === 'going' || (state.step === 'expired' && !state.added);
  const started = state.step === 'started';
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    lane.setAccount(null);
    if (!armed) {
      void lane.runCheck();
      return;
    }
    const typed = proofOf(new FormData(event.currentTarget));
    if (proof && !typed) {
      lane.setAccount({ field: 'password', message: 'Type your account password.' });
      return;
    }
    void lane.confirm(proof ? typed : undefined);
  };
  const apps = (urns: readonly string[]) => list(urns.map(source.appName));
  const title = started
    ? restore?.status === 'succeeded'
      ? 'Restored'
      : restore?.status === 'rolled-back'
        ? 'Not restored'
        : `Restoring ${subject}`
    : `Restore ${subject} to ${when}?`;
  const progress = started && (!restore || restore.status === 'running');
  return (
    <form
      ref={form}
      part="lane.panel"
      className="ml-ask"
      style={style}
      data-state={closing ? 'closed' : 'open'}
      data-placement="top"
      inert={closing}
      role="dialog"
      aria-modal="true"
      aria-labelledby="ml-ask-title"
      tabIndex={-1}
      onSubmit={submit}
      data-step={step}
    >
      <h2 part="lane.panel.title" id="ml-ask-title">
        {title}
      </h2>
      <div part="lane.panel.body" className="ml-ask-body">
        {started ? (
          <>
            <div className="ml-doing" data-number={progress && !themed && restore?.percent != null ? '' : undefined}>
              {progress && !themed ? <WorkProgress label="Restoring" value={restore?.percent ?? undefined} /> : null}
              <p className={restore?.status === 'rolled-back' ? 'ml-problem' : undefined}>
                {restore?.message ?? (whole ? 'Orbis restarts on its own.' : 'Getting ready.')}
              </p>
            </div>
            {progress && lane.stopping.proof ? <Proof code={source.proof.code} account={account} /> : null}
            {progress && lane.stopping.problem ? <Problem>{lane.stopping.problem}</Problem> : null}
            {progress && themed ? (
              <div className="ml-progress" role="progressbar" aria-label="Restoring" aria-valuenow={restore?.percent ?? undefined}>
                <span style={{ transform: `scaleX(${(restore?.percent ?? 0) / 100})` }} data-unknown={restore?.percent == null ? '' : undefined} />
              </div>
            ) : null}
          </>
        ) : (
          <>
            {targets.length > 1 && !item ? (
              <div className="ml-pick" data-open={choosing || undefined}>
                <button
                  type="button"
                  className="ml-pick-now"
                  aria-expanded={choosing}
                  disabled={step === 'adding' || step === 'going'}
                  onClick={() => setChoosing(!choosing)}
                >
                  {state.target.app ? (
                    <AppPicture src={source.appIcon(state.target.app)} width={24} height={24} />
                  ) : (
                    <span className="ml-orbis-tile" aria-hidden="true" />
                  )}
                  <span>{state.target.app ? name : 'Everything'}</span>
                  <IconChevronDown size={16} aria-hidden="true" />
                </button>
                {choosing ? (
                  <ul className="ml-pick-list">
                    {targets.map((target) => (
                      <li key={target.app ?? 'all'}>
                        <button
                          type="button"
                          aria-pressed={target.app === state.target.app}
                          onClick={() => {
                            setChoosing(false);
                            lane.choose(target);
                          }}
                        >
                          {target.app ? (
                            <AppPicture src={source.appIcon(target.app)} width={24} height={24} />
                          ) : (
                            <span className="ml-orbis-tile" aria-hidden="true" />
                          )}
                          <span>{target.app ? source.appName(target.app) : 'Everything'}</span>
                          {target.app === state.target.app ? <IconCheck size={16} aria-hidden="true" /> : null}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : item ? (
              <p className="ml-pick-file">
                <IconFile size={20} aria-hidden="true" />
                <span>
                  {item} <span className="ml-muted">from {name}</span>
                </span>
              </p>
            ) : null}
            <p>
              {whole
                ? `Settings, accounts and the data of ${parts ? parts.replaces.length : stop.shape.apps.length} apps are replaced. Apps stop and Orbis restarts.`
                : `The current ${item ? 'version' : 'data'} is replaced${warning ? '' : ' and saved first, so you can undo this'}. ${name} stops for a moment.`}
            </p>
            {parts?.returns.length ? <p>{apps(parts.returns.map(({ urn }) => urn))} with its data comes back.</p> : null}
            {parts?.left.length ? (
              <p>{apps(parts.left.map(({ urn }) => urn))} stays as it is now, because this moment does not hold all of it.</p>
            ) : null}
            {gone.length ? (
              <Problem>
                {apps(gone)} and all {gone.length === 1 ? 'its' : 'their'} data {gone.length === 1 ? 'is' : 'are'} removed, added after this moment.
              </Problem>
            ) : null}
            {whole && check && !check.withoutSafety ? (
              <Switch
                className="ml-switch-row"
                checked={lane.addFirst}
                disabled={step !== 'ready'}
                onCheckedChange={(on) => lane.setAddFirst(on)}
                label="Save the server as it is now first"
              />
            ) : null}
            {warning ? <Problem>{warning}</Problem> : null}
            {check?.withoutSafety ? (
              <Switch
                className="ml-switch-row ml-unsafe"
                checked={'unsafe' in state && state.unsafe === true}
                disabled={!armed}
                onCheckedChange={(on) => lane.acceptUnsafe(on)}
                label="Restore without a safety copy"
              />
            ) : null}
            {state.step === 'expired' && state.added ? <p>The new moment is saved. Check once more before restoring.</p> : null}
            {proof && state.step !== 'expired' && state.step !== 'check-failed' ? <Proof code={source.proof.code} account={account} /> : null}
            {state.step === 'check-failed' || (state.step === 'refused' && !(account && proof)) ? <Problem>{state.reason}</Problem> : null}
            {step === 'adding' ? <p className="ml-muted">Saving the server as it is now.</p> : null}
            {check ? <Details check={check} /> : null}
          </>
        )}
      </div>
      <footer part="lane.panel.actions" className="ml-ask-foot">
        {started ? (
          progress ? (
            restore?.canCancel ? (
              <Button
                type="button"
                data-cancel
                disabled={lane.stopping.busy}
                onClick={(event) => void lane.cancelRestore(event.currentTarget.form ? proofOf(new FormData(event.currentTarget.form)) : undefined)}
              >
                {lane.stopping.busy ? 'Stopping…' : 'Cancel'}
              </Button>
            ) : null
          ) : (
            <Button type="button" intent="primary" onClick={() => lane.closeSheet()}>
              Done
            </Button>
          )
        ) : (
          <>
            <Button
              type="button"
              data-cancel
              disabled={step !== 'adding' && !canClose(state)}
              onClick={() => (step === 'adding' ? void lane.stopAdding() : lane.closeSheet())}
            >
              Cancel
            </Button>
            <Button type="submit" intent="primary" disabled={busy || !source.operator || (armed && needsUnsafe(state))}>
              {step === 'what' || step === 'checking' || (state.step === 'expired' && !state.added)
                ? 'Checking…'
                : step === 'going' || step === 'adding'
                  ? 'Restoring…'
                  : armed
                    ? 'Restore'
                    : 'Check again'}
            </Button>
          </>
        )}
      </footer>
    </form>
  );
}
