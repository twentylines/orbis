import { IconAlertTriangle, IconCheck, IconChevronDown, IconClockHour4, IconFile } from '@tabler/icons-react';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Switch } from '@/components/ui/Switch/Switch';
import type { HistoryCheck } from '../history/history-api';
import type { AccountProblem } from '../system-backups/backup-account-fields';
import type { BackupCredentials } from '../system-backups/backup-api';
import { canClose, needsUnsafe, replacedApps, safetyOf, targetsOf, type PutBack } from './lane-model';
import { baseName, dayLabelLower, list, size, time, weekdayDate, whyLabel } from './lane-words';
import type { MemoryLaneController } from './use-memory-lane';

export function NotIncluded({ notes }: { notes: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!notes.length) return null;
  return (
    <div className="ml-fold">
      <button type="button" className="ml-fold-button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        Not included · <span className="ml-num">{notes.length}</span>
        <IconChevronDown size={14} aria-hidden="true" />
      </button>
      <ul id={id} className="ml-notes" hidden={!open}>
        {notes.map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>
    </div>
  );
}

function Mark({ state, number }: { state: 'done' | 'warn' | 'current' | 'later'; number: number }) {
  return <span className="ml-step-mark">{state === 'done' ? <IconCheck size={14} stroke={2.2} aria-hidden="true" /> : number}</span>;
}

function CheckFacts({
  check,
  whole,
  name,
  item,
  appName,
}: {
  check: HistoryCheck;
  whole: boolean;
  name: string;
  item: string | null;
  appName: (urn: string) => string;
}) {
  const { replaces, returns, left } = replacedApps(check);
  return (
    <dl className="ml-check">
      <div>
        <dt>Version</dt>
        <dd>
          {check.version === check.installedVersion ? (
            <>
              Same as now · Orbis <span className="ml-num">{check.version}</span>
            </>
          ) : (
            <>
              Made with Orbis <span className="ml-num">{check.version}</span> · this server runs{' '}
              <span className="ml-num">{check.installedVersion}</span>
            </>
          )}
        </dd>
      </div>
      <div>
        <dt>Contents</dt>
        <dd>
          {whole ? `Orbis and ${replaces.length + returns.length} apps` : (item ?? name)} · <span className="ml-num">{size(check.bytes)}</span>
        </dd>
      </div>
      <div>
        <dt>Replaces</dt>
        <dd>{whole ? `Settings, accounts and the data of ${replaces.length} apps` : item ? `${item} in ${name}` : `${name}’s data`}</dd>
      </div>
      {returns.length ? (
        <div>
          <dt>Brings back</dt>
          <dd>{list(returns.map(({ urn }) => appName(urn)))} with their data</dd>
        </div>
      ) : null}
      {left.length ? (
        <div>
          <dt>Left out</dt>
          <dd className="ml-amber-text">{list(left.map(({ urn }) => appName(urn)))} · not complete here, stays as it is now</dd>
        </div>
      ) : null}
    </dl>
  );
}

function proofOf(form: FormData): BackupCredentials | undefined {
  const password = form.get('password');
  const code = form.get('totpCode');
  if (typeof password !== 'string' || !password) return undefined;
  return { password, ...(typeof code === 'string' && code ? { totpCode: code } : {}) };
}

function Proof({ code, account }: { code: boolean; account: AccountProblem | null }) {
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

function confirmButtonLabel(state: PutBack, name: string, retry: boolean) {
  if (state.step === 'ready' || retry) return state.target.path ? 'Put back' : state.target.app ? `Put back ${name}` : 'Put back whole server';
  if (state.step === 'adding') return 'Adding a moment…';
  if (state.step === 'going') return 'Putting back…';
  return 'Check again';
}

/** What, then the check of what would be replaced, then the confirmation that names it. */
export function PutBackSheet({ lane, phone }: { lane: MemoryLaneController; phone: boolean }) {
  const state = lane.sheet;
  const { source } = lane;
  const [choosing, setChoosing] = useState(false);

  const stop = lane.current;
  const step = state?.step;
  useEffect(() => {
    if (step === 'what') void lane.runCheck();
  }, [step, lane.runCheck]);
  if (!state || stop.kind !== 'moment') return null;
  const { moment } = stop;
  const targets = targetsOf(stop, lane.scope);
  const whole = state.target.app === null;
  const name = state.target.app ? source.appName(state.target.app) : 'the whole server';
  const item = state.target.path ? baseName(state.target.path) : null;
  const subject = item ?? name;
  const account = lane.account;
  const check = 'check' in state ? state.check : null;
  const when = `${dayLabelLower(moment.at)} at ${time(moment.at)}`;
  const gone = check?.gone ?? [];
  const closing = canClose(state);
  const restore = lane.restore;
  const keptAt = restore?.safetyMoment ? lane.stops.find((each) => each.kind === 'moment' && each.moment.id === restore.safetyMoment) : undefined;
  const proof = source.proof.restore;
  const retry = state.step === 'refused' && source.operator && state.check !== null && state.check.until > Date.now();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    lane.setAccount(null);
    if (state.step !== 'ready' && !retry) {
      void lane.runCheck();
      return;
    }
    const typed = proofOf(new FormData(event.currentTarget));
    if (proof && !typed) {
      lane.setAccount({ field: 'password', message: 'Type your account password to put this back.' });
      return;
    }
    void lane.confirm(proof ? typed : undefined);
  };
  const checkState =
    step === 'ready' || step === 'adding' || step === 'going' || step === 'started'
      ? 'done'
      : step === 'expired' || step === 'check-failed'
        ? 'warn'
        : 'current';
  const confirming = step === 'ready' || step === 'adding' || step === 'going' || step === 'refused';
  return (
    <form
      part="lane.panel"
      className="ml-sheet"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ml-sheet-title"
      tabIndex={-1}
      onSubmit={submit}
      data-step={step}
    >
      {phone ? <span className="ml-grab" aria-hidden="true" /> : null}
      <header className="ml-sheet-head">
        <div>
          <h2 part="lane.panel.title" id="ml-sheet-title">
            Put back
          </h2>
          <p>
            {weekdayDate(moment.at)} · <span className="ml-num">{time(moment.at)}</span> · {whyLabel(moment, source.appName)}
          </p>
        </div>
      </header>
      <div part="lane.panel.body" className="ml-sheet-body">
        <section className="ml-step" data-state="done">
          <div className="ml-step-head">
            <Mark state="done" number={1} />
            <h3>What</h3>
            <span className="ml-step-sum">
              {whole ? (
                <span>
                  Everything <span className="ml-muted">· Orbis, accounts and {stop.shape.apps.length} apps</span>
                </span>
              ) : item ? (
                <>
                  <IconFile size={20} aria-hidden="true" />
                  <span>
                    {item} <span className="ml-muted">· from {name}</span>
                  </span>
                </>
              ) : (
                <>
                  <img src={source.appIcon(state.target.app as string)} alt="" width={20} height={20} />
                  <span>
                    {name} <span className="ml-muted">· its data only</span>
                  </span>
                </>
              )}
            </span>
            {targets.length > 1 &&
            !item &&
            (step === 'ready' || step === 'expired' || step === 'check-failed' || step === 'refused' || step === 'checking') ? (
              <button type="button" className="ml-link ml-step-change" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
                Change
              </button>
            ) : null}
          </div>
          {choosing ? (
            <ul className="ml-what-list">
              {targets.map((target) => {
                const on = target.app === state.target.app;
                return (
                  <li key={target.app ?? 'all'}>
                    <button
                      type="button"
                      className="ml-what-option"
                      aria-pressed={on}
                      onClick={() => {
                        setChoosing(false);
                        lane.choose(target);
                      }}
                    >
                      {target.app ? (
                        <img src={source.appIcon(target.app)} alt="" width={20} height={20} />
                      ) : (
                        <span className="ml-orbis-tile" aria-hidden="true" />
                      )}
                      <span>{target.app ? source.appName(target.app) : 'Everything'}</span>
                      {on ? <IconCheck size={16} aria-hidden="true" /> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
        <section className="ml-step" data-state={checkState}>
          <div className="ml-step-head">
            <Mark state={checkState} number={2} />
            <h3>Check</h3>
            <span className="ml-step-sum" aria-live="polite">
              {step === 'what' || step === 'checking' ? (
                <span className="ml-muted">Checking what would be replaced…</span>
              ) : step === 'check-failed' ? (
                <span className="ml-danger-text">Could not check</span>
              ) : state.step === 'expired' ? (
                <span className="ml-amber-text">{state.stale ? 'Out of date' : 'Ran out'}</span>
              ) : check ? (
                <span>
                  Checked · good until <span className="ml-num">{time(check.until)}</span>
                </span>
              ) : null}
            </span>
          </div>
          <div className="ml-step-body">
            {state.step === 'check-failed' ? <p className="ml-problem">{state.reason}</p> : null}
            {state.step === 'expired' ? (
              <p className="ml-expired">
                <IconClockHour4 size={16} aria-hidden="true" />
                <span>
                  {state.added ? 'The new moment is saved. ' : ''}
                  {state.stale ? (
                    'The server no longer accepts this check, for example because Orbis restarted.'
                  ) : (
                    <>
                      The check ran out at <span className="ml-num">{time(state.check.until)}</span>.
                    </>
                  )}{' '}
                  Check again before putting back.
                </span>
              </p>
            ) : null}
            {check && state.step !== 'expired' ? <CheckFacts check={check} whole={whole} name={name} item={item} appName={source.appName} /> : null}
            {check && gone.length && state.step !== 'expired' ? (
              <div className="ml-gone" role="note">
                <p>
                  <b>{gone.length === 1 ? `${source.appName(gone[0] as string)} would be gone.` : `${gone.length} apps would be gone.`}</b>{' '}
                  {gone.length === 1 ? 'It was' : 'They were'} added after {weekdayDate(moment.at)}, so{' '}
                  {gone.length === 1 ? 'it and its' : 'they and their'} data are removed.
                </p>
                <ul>
                  {gone.map((urn) => (
                    <li key={urn}>
                      <img src={source.appIcon(urn)} alt="" width={20} height={20} />
                      <span>{source.appName(urn)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {check && state.step !== 'expired' ? <NotIncluded notes={safetyOf(check).notes} /> : null}
          </div>
        </section>
        {confirming ? (
          <section className="ml-step" data-state="current" data-new="">
            <div className="ml-step-head">
              <Mark state="current" number={3} />
              <h3>Confirm</h3>
            </div>
            <div className="ml-step-body">
              <p className="ml-confirm-title">{whole ? `Put back the whole server to ${when}?` : `Put back ${subject} to ${when}?`}</p>
              {whole && check ? (
                <>
                  <p className="ml-danger">
                    <b>Replaces settings, accounts and the data of {replacedApps(check).replaces.length} apps.</b>
                    {gone.length ? ` Removes ${list(gone.map(source.appName))} with ${gone.length === 1 ? 'its' : 'their'} data.` : ''} Apps stop and
                    Orbis restarts.
                  </p>
                  {check.withoutSafety ? null : (
                    <Switch
                      className="ml-switch-row"
                      checked={lane.addFirst}
                      disabled={step !== 'ready'}
                      onCheckedChange={(on) => lane.setAddFirst(on)}
                      label={
                        <span className="ml-switch-text">
                          <b>Add a moment first</b>
                          <span>Keeps the server as it is now, so you can come back.</span>
                        </span>
                      }
                    />
                  )}
                </>
              ) : (
                <>
                  <p className="ml-danger">
                    <b>{item ? `Replaces ${item} in ${name}.` : `Replaces ${name}’s current data.`}</b> {name} stops for a moment.
                  </p>
                  {check && safetyOf(check).warning ? null : (
                    <p className="ml-kept">
                      <IconCheck size={16} aria-hidden="true" />
                      <span>
                        {item
                          ? `The present ${item} is kept in a new moment first, so you can take it out again.`
                          : `${name} as it is now is kept first, automatically.`}
                      </span>
                    </p>
                  )}
                </>
              )}
              {check && safetyOf(check).warning ? (
                <>
                  <p className="ml-problem ml-no-safety" role="alert">
                    <IconAlertTriangle size={16} aria-hidden="true" />
                    <span>
                      <b>No safety copy.</b> {safetyOf(check).warning}
                    </span>
                  </p>
                  {check.withoutSafety ? (
                    <Switch
                      className="ml-switch-row ml-unsafe"
                      checked={'unsafe' in state && state.unsafe === true}
                      disabled={step !== 'ready' && !retry}
                      onCheckedChange={(on) => lane.acceptUnsafe(on)}
                      label={
                        <span className="ml-switch-text">
                          <b>Put back without a safety copy</b>
                          <span>What Orbis cannot keep first is lost.</span>
                        </span>
                      }
                    />
                  ) : null}
                </>
              ) : null}
              {proof && (step === 'ready' || step === 'going' || retry) ? <Proof code={source.proof.code} account={account} /> : null}
              {state.step === 'refused' && !(account && proof) ? (
                <p className="ml-problem" role="alert">
                  <IconAlertTriangle size={16} aria-hidden="true" />
                  <span>{state.reason}</span>
                </p>
              ) : null}
              {step === 'adding' ? <p className="ml-muted ml-working">Adding a moment of the server as it is now. Putting back follows.</p> : null}
            </div>
          </section>
        ) : null}
        {state.step === 'started' ? (
          <section className="ml-step" data-state={restore?.status === 'rolled-back' ? 'warn' : 'current'} data-new="" aria-live="polite">
            <div className="ml-step-head">
              <Mark state={restore?.status === 'succeeded' ? 'done' : 'current'} number={3} />
              <h3>{restore?.status === 'succeeded' ? 'Done' : restore?.status === 'rolled-back' ? 'Not put back' : 'Putting back'}</h3>
            </div>
            <div className="ml-step-body">
              <p className={restore?.status === 'rolled-back' ? 'ml-problem' : undefined}>
                {restore?.message ?? (whole ? 'Orbis is putting the server back. It restarts on its own.' : `Putting back ${subject}.`)}
              </p>
              {restore?.status === 'succeeded' && !whole && keptAt?.kind === 'moment' ? (
                <p className="ml-kept">
                  <IconCheck size={16} aria-hidden="true" />
                  <span>
                    {item ? 'The version it replaced' : `${name} as it was before`} is kept in the moment of {dayLabelLower(keptAt.moment.at)} at{' '}
                    <span className="ml-num">{time(keptAt.moment.at)}</span>.
                  </span>
                </p>
              ) : null}
              {restore?.status === 'running' && lane.stopping.proof ? <Proof code={source.proof.code} account={account} /> : null}
              {restore?.status === 'running' && lane.stopping.problem ? (
                <p className="ml-problem" role="alert">
                  <IconAlertTriangle size={16} aria-hidden="true" />
                  <span>{lane.stopping.problem}</span>
                </p>
              ) : null}
              {restore?.status === 'running' ? (
                <div className="ml-progress" role="progressbar" aria-label="Putting back" aria-valuenow={restore.percent ?? undefined}>
                  <span style={{ transform: `scaleX(${(restore.percent ?? 0) / 100})` }} data-unknown={restore.percent === null ? '' : undefined} />
                </div>
              ) : null}
            </div>
          </section>
        ) : null}
      </div>
      <footer part="lane.panel.actions" className="ml-sheet-foot">
        {state.step === 'adding' ? (
          <Button type="button" onClick={() => void lane.stopAdding()}>
            Stop
          </Button>
        ) : state.step === 'started' ? (
          restore?.status === 'running' && restore.canCancel ? (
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
          <Button type="button" data-cancel disabled={!closing} onClick={() => lane.closeSheet()}>
            Cancel
          </Button>
        )}
        <span className="ml-space" />
        {state.step === 'started' ? (
          restore?.status === 'running' ? null : (
            <Button type="button" intent="primary" onClick={() => lane.closeSheet()}>
              Done
            </Button>
          )
        ) : (
          <Button
            type="submit"
            intent={step === 'ready' || retry ? 'danger' : 'primary'}
            disabled={
              step === 'what' ||
              step === 'checking' ||
              step === 'adding' ||
              step === 'going' ||
              !source.operator ||
              ((step === 'ready' || retry) && needsUnsafe(state))
            }
          >
            {step === 'what' || step === 'checking'
              ? 'Checking…'
              : confirmButtonLabel(state, state.target.app ? source.appName(state.target.app) : name, retry)}
          </Button>
        )}
      </footer>
    </form>
  );
}
