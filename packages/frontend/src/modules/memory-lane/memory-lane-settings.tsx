import { AppPicture } from '@/components/app-logo/app-logo';
import './memory-lane-settings.css';
import { IconAlertTriangle, IconChevronRight, IconClock, IconDeviceFloppy, IconKey, IconLock, IconServer, IconX } from '@tabler/icons-react';
import { useEffect, useId, useReducer, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { Grow } from '@/components/ui/Grow/Grow';
import { Input } from '@/components/ui/Input';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { Switch } from '@/components/ui/Switch/Switch';
import { TimeField, useTimeField } from '@/components/ui/TimeField/TimeField';
import { ChosenServer, useCluster, type ClusterServer } from '@/desktop/cluster';
import { useWindowVisible } from '@/desktop/window-visibility';
import { copyText } from '@/lib/clipboard';
import { RecoveryProgressBar } from '@/components/recovery-progress/recovery-progress';
import { useThemed } from '@/modules/themes/theme-box';
import { SheetCard, SheetRow } from '@/modules/settings/components/setting-rows/sheet-rows';
import type { BackupCredentials } from '../system-backups/backup-api';
import { accountProblem, BackupAccountFields, type AccountProblem } from '../system-backups/backup-account-fields';
import { readRecoveryKey, type HistorySchedule, type HistorySnapshot } from '../history/history-api';
import { useHistory, useHistoryActions } from '../history/use-history';
import { useMemoryLaneOpener } from './enter-memory-lane';
import { acceptsSameDisk, sameDisk, shapeOf, type SameDisk, type SameDiskEvent } from './lane-model';
import { ago, dayLabel, nextLabel, recoveryKeyText, restoreSubject, scheduleLabel, serverClock, size, time, whyLabel } from './lane-words';
import { MemoryLaneCard, type Tone } from './memory-lane-card';
import { MEMORY_LANE } from './memory-lane-name';
import { LaneServers } from './lane-servers';
import { useOrbisLaneSource, usePairedLaneSource } from './orbis-lane-source';
import type { LaneSource } from './lane-source';
import { markRestoreSeen, restoreSeen } from './restore-notice';

type History = Extract<HistorySnapshot, { available: true }>;
type Fold = 'schedule' | 'place' | 'key' | 'stop';
type Status = {
  tone: Tone;
  title: string;
  line?: string;
  text: string;
  tail?: string | undefined;
  more?: string | undefined;
  value?: string | undefined;
  first?: boolean;
  action?: { label: string; run: () => void };
};

const PREVIEW = 5;
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const reason = (error: unknown) => (error instanceof Error && error.message ? error.message : 'This did not work. Try again.');
const credentialsOf = (form: HTMLFormElement): BackupCredentials => {
  const data = new FormData(form);
  const totpCode = String(data.get('totpCode') ?? '').trim();
  return { password: String(data.get('password') ?? ''), ...(totpCode ? { totpCode } : {}) };
};

/** A refusal in plain words, or on the password or code field it is about. */
function useRefusal() {
  const [problem, setProblem] = useState<string | null>(null);
  const [account, setAccount] = useState<AccountProblem | null>(null);
  return {
    problem,
    account,
    say: setProblem,
    clear: () => {
      setProblem(null);
      setAccount(null);
    },
    fail: (error: unknown) => {
      const field = accountProblem(error);
      setAccount(field);
      setProblem(field ? null : reason(error));
    },
  };
}

function placeLabel(history: History) {
  const { place } = history;
  const free = place.freeBytes === null ? '' : ` · ${size(place.freeBytes)} free`;
  if (!place.folder) return `Next to Orbis${free}`;
  if (place.state === 'away') return 'Backup disk away';
  if (place.state === 'wrong') return 'Another history on the disk';
  if (place.state === 'full') return 'Backup disk full';
  if (place.sameDisk) return `Same disk as Orbis${free}`;
  return `Backup disk${free}`;
}

/** The same place, as a short value and what it is. */
function placeFact({ place }: History) {
  const free = place.freeBytes === null ? null : `${size(place.freeBytes)} free`;
  const name = place.folder ? (place.sameDisk ? 'Same disk as Orbis' : 'Backup disk') : 'Next to Orbis';
  if (place.folder && place.state === 'away') return { value: 'Away', label: 'Backup disk' };
  if (place.folder && place.state === 'wrong') return { value: 'Wrong disk', label: 'Backup disk' };
  if (place.folder && place.state === 'full') return { value: 'Full', label: 'Backup disk' };
  return free ? { value: free, label: name } : { value: name, label: 'Backups' };
}

/** The moments that arrived while the page was open. */
function useArrived(ids: string[] | undefined) {
  const known = useRef<Set<string> | null>(null);
  const [arrived, setArrived] = useState<ReadonlySet<string>>(new Set());
  const key = ids?.join(' ');
  useEffect(() => {
    if (key === undefined) return;
    const ids = key.split(' ');
    const before = known.current;
    known.current = new Set(ids);
    if (before) setArrived(new Set(ids.filter((id) => !before.has(id))));
  }, [key]);
  return arrived;
}

/** The Memory Lane page in Settings, for this server or the one chosen on top. */
export function MemoryLaneSettings({ bring }: { bring: ReactNode }) {
  return (
    <ChosenServer>
      <LaneOfServer bring={bring} />
    </ChosenServer>
  );
}

function LaneOfServer({ bring }: { bring: ReactNode }) {
  const server = useCluster().selectedServer;
  const themed = useThemed();
  if (useAppContext().user?.operator !== true) return null;
  return (
    <div className={themed ? 'setting-cards' : 'mls'}>
      <LaneServers />
      {server && !server.local ? <PairedLane key={server.id} server={server} /> : <OwnLane bring={bring} />}
    </div>
  );
}
function PairedLane({ server }: { server: ClusterServer }) {
  return <Lane source={usePairedLaneSource(useWindowVisible(), server)} />;
}
function OwnLane({ bring }: { bring: ReactNode }) {
  return <Lane source={useOrbisLaneSource(useWindowVisible())} bring={bring} />;
}

/** How the history is doing, the newest moments, and its settings. */
function Lane({ source, bring }: { source: LaneSource; bring?: ReactNode }) {
  const visible = useWindowVisible();
  const { operator, server } = source;
  const query = useHistory(visible && operator, server?.id);
  const actions = useHistoryActions(server?.id);
  const themed = useThemed();
  const { open, lane } = useMemoryLaneOpener(source);
  const [fold, setFold] = useState<Fold | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [seen, setSeen] = useState<string | null>(null);
  const foldId = useId();
  const data = query.data;
  const history = data?.available ? data : undefined;
  const zone = history ? serverClock(history.zone) : null;
  const close = () => setFold(null);
  const backUp = () => {
    setFeedback(null);
    actions.add.mutate(undefined, { onError: (error) => setFeedback(reason(error)) });
  };
  const cancel = (id: string) => actions.cancel.mutate(id, { onError: (error) => setFeedback(reason(error)) });
  const stopped = (id: string) => {
    markRestoreSeen(id);
    setSeen(id);
  };
  const stopRestore = (id: string) => {
    setFeedback(null);
    if (source.proof.stop ?? source.proof.restore) setFold('stop');
    else actions.cancelRestore.mutate({ id }, { onSuccess: () => stopped(id), onError: (error) => setFeedback(reason(error)) });
  };

  /** What only the server itself can change. */
  const there = (label: string, id: Fold): Status['action'] =>
    server
      ? server.url
        ? { label: `Open ${server.name}`, run: () => window.open(server.url, '_blank', 'noopener') }
        : undefined
      : { label, run: () => setFold(id) };

  const status = ((): Status => {
    if (query.isPending) return { tone: undefined, title: '', text: 'Reading the history…' };
    if (query.error)
      return { tone: 'danger', title: 'Not available', text: query.error.message, action: { label: 'Try again', run: () => void query.refetch() } };
    if (!history) return { tone: undefined, title: 'Not available', text: source.problem ?? 'This server runs an older Orbis without Memory Lane.' };
    if (feedback) return { tone: 'danger', title: 'That did not work', text: feedback };
    const { restore, run, place, moments } = history;
    const subject = restoreSubject(source.appName, restore?.app, restore?.path);
    if (history.locked)
      return {
        tone: 'warning',
        title: 'Locked',
        line: 'It needs its recovery key.',
        text: 'Locked. It needs its recovery key.',
        action: there('Unlock', 'key'),
      };
    if (place.state === 'wrong')
      return {
        tone: 'warning',
        title: 'Wrong disk',
        text: 'Another history is on the backup disk. Choose another folder.',
        action: there('Choose folder', 'place'),
      };
    if (place.state === 'full')
      return {
        tone: 'warning',
        title: 'Disk full',
        line: 'New moments cannot be added.',
        text: 'The backup disk is full. New moments cannot be added.',
        action: there('Choose folder', 'place'),
      };
    if (run?.status === 'failed') {
      const good = moments.find((moment) => moment.whole && moment.apps.every(({ complete }) => complete));
      return {
        tone: 'danger',
        title: 'Backup failed',
        line: run.message,
        text: `Last backup failed: ${run.message}`,
        tail: good ? ` · last good ${dayLabel(good.at).toLowerCase()} ${time(good.at)}` : undefined,
        action: { label: 'Try again', run: backUp },
      };
    }
    if (place.state === 'away')
      return {
        tone: 'warning',
        title: 'Disk away',
        text: history.problem ?? 'The backup disk is away. New moments wait until it is back.',
        action: there('Choose folder', 'place'),
      };
    if (history.problem) return { tone: 'warning', title: 'Needs attention', text: history.problem };
    if (run?.status === 'running')
      return {
        tone: undefined,
        title: 'Starting',
        text: run.message ? `Backing up · ${run.message.replace(/\.$/, '')}` : 'Backing up',
        value: run.percent === null ? undefined : `${run.percent}%`,
        action: { label: 'Cancel', run: () => cancel(run.id) },
      };
    if (restore?.status === 'running')
      return {
        tone: undefined,
        title: 'Starting',
        text: `Restoring ${subject ?? 'the server'}`,
        value: restore.percent === null ? undefined : `${restore.percent}%`,
        action: restore.canCancel ? { label: 'Cancel', run: () => stopRestore(restore.id) } : undefined,
      };
    const last = moments[0];
    const when = last ? ago(last.at) : 'no backup yet';
    const title = when.charAt(0).toUpperCase() + when.slice(1);
    if (!last)
      return {
        tone: undefined,
        title,
        line: 'Go back to any day, with your apps, their data and your Home',
        text: 'Saves your apps, their data and your Home, so you can go back to any day.',
        first: true,
      };
    if (history.keySaved === false) return { tone: undefined, title, text: 'The recovery key is not saved yet.' };
    const next = history.next ? nextLabel(history.next) : undefined;
    return {
      tone: undefined,
      title,
      line: 'Last backup',
      more: next && `next ${next}`,
      text: `Safe · last moment ${when}`,
      tail: next && ` · next ${next}`,
    };
  })();

  const undone =
    history?.restore?.status === 'rolled-back' && !restoreSeen(history.restore.id) && seen !== history.restore.id ? history.restore : null;
  const busy = history?.run?.status === 'running' || history?.restore?.status === 'running';
  const primary = status.action ? (
    <Button
      size="sm"
      intent={status.tone ? 'primary' : undefined}
      variant={status.tone ? 'default' : 'outline'}
      onClick={status.action.run}
      data-setting-review={status.action.label === 'Try again' ? 'create-backup' : undefined}
    >
      {status.action.label}
    </Button>
  ) : history && !busy ? (
    <Button size="sm" intent="primary" onClick={backUp} disabled={actions.add.isPending} data-setting-review="create-backup">
      {actions.add.isPending ? 'Starting…' : 'Back up now'}
    </Button>
  ) : null;
  const progress =
    history?.run?.status === 'running' ? history.run.percent : history?.restore?.status === 'running' ? history.restore.percent : undefined;

  const _chip = (id: Fold, label: string, Icon: typeof IconClock, amber = false) => (
    <Button
      size="sm"
      variant="outline"
      className="mls-chip"
      data-tone={amber ? 'amber' : undefined}
      aria-haspopup="dialog"
      disabled={Boolean(server) && id !== 'schedule'}
      onClick={() => setFold(id)}
    >
      <Icon size={16} aria-hidden="true" />
      <span>{label}</span>
    </Button>
  );

  const moments = history?.moments ?? [];
  const arrived = useArrived(history?.moments.slice(0, PREVIEW).map(({ id }) => id));
  const amberPlace = ['wrong', 'full'].includes(history?.place.state ?? '') || (Boolean(history?.place.folder) && history?.place.sameDisk === true);
  const placeIcon = history?.place.folder ? IconDeviceFloppy : IconServer;
  const fact = (id: Fold, value: string, label: string, Icon: typeof IconClock, amber = false) => {
    const words = (
      <>
        <Icon size={20} aria-hidden="true" />
        <b>{value}</b>
        <span>{label}</span>
      </>
    );
    const tone = amber ? 'amber' : undefined;
    return server && id !== 'schedule' ? (
      <div className="mlc-fact" data-tone={tone}>
        {words}
      </div>
    ) : (
      <button type="button" className="mlc-fact" data-tone={tone} aria-haspopup="dialog" onClick={() => setFold(id)}>
        {words}
      </button>
    );
  };
  const place = history ? placeFact(history) : null;
  const main = status.action ?? (history && !busy ? { label: actions.add.isPending ? 'Starting…' : 'Back up now', run: backUp } : null);
  const quiet = Boolean(status.action) && !status.tone;
  const result = undone ? (
    <div className="mls-row mls-result">
      <IconAlertTriangle size={16} className="mls-glyph" aria-hidden="true" />
      <p>
        {restoreSubject(source.appName, undone.app, undone.path) ?? 'The server'} was not restored. {undone.message}
      </p>
      <button type="button" className="mls-link" onClick={() => open(undone.app, null, undone.moment)}>
        Choose another
      </button>
      <button type="button" className="mls-dismiss" aria-label="Dismiss" onClick={() => stopped(undone.id)}>
        <IconX size={16} aria-hidden="true" />
      </button>
    </div>
  ) : null;
  return (
    <>
      {themed ? (
        <SheetCard
          id="setting-memory-lane"
          heading={`${foldId}-status`}
          title="Backup status"
          tab="Backup"
          action={
            <>
              <Button data-ml-enter="" disabled={!history || moments.length === 0} onClick={(event) => open(null, event.currentTarget)}>
                Restore…
              </Button>
              {primary}
            </>
          }
        >
          <p className="sheet-about" aria-live="polite">
            {status.text}
            {status.tail}
            {status.value ? ` ${status.value}` : null}
          </p>
          {progress === undefined ? null : <RecoveryProgressBar label="Backup progress" percentage={progress ?? undefined} />}
          {result}
          {history ? (
            <>
              <SheetRow label="Saved on" labelId={`${foldId}-place`} detail={placeLabel(history)}>
                {server ? null : (
                  <Button aria-haspopup="dialog" aria-describedby={`${foldId}-place-detail`} onClick={() => setFold('place')}>
                    Change…
                  </Button>
                )}
              </SheetRow>
              <SheetRow
                label="Schedule"
                labelId={`${foldId}-schedule`}
                detail={`${scheduleLabel(history.schedule)}${zone && history.schedule.every !== 'never' ? ` ${zone}` : ''}`}
              >
                <Button aria-haspopup="dialog" aria-describedby={`${foldId}-schedule-detail`} onClick={() => setFold('schedule')}>
                  Change…
                </Button>
              </SheetRow>
              {!history.locked && history.keySaved === null ? null : (
                <SheetRow
                  label="Recovery key"
                  labelId={`${foldId}-key`}
                  detail={history.locked ? 'Needed to unlock the backups' : history.keySaved ? 'Saved' : 'Not saved yet'}
                >
                  {server ? null : (
                    <Button aria-haspopup="dialog" aria-describedby={`${foldId}-key-detail`} onClick={() => setFold('key')}>
                      {history.locked ? 'Unlock…' : 'Show…'}
                    </Button>
                  )}
                </SheetRow>
              )}
            </>
          ) : null}
        </SheetCard>
      ) : (
        <MemoryLaneCard
          source={source}
          history={history}
          moment={moments[0]}
          visible={visible}
          tone={status.tone}
          title={status.title}
          text={status.line ?? status.text}
          more={status.more}
          first={status.first}
          actions={
            <>
              {main ? (
                <Button
                  className="mlc-main"
                  intent={quiet ? undefined : 'primary'}
                  variant={quiet ? 'outline' : 'default'}
                  onClick={main.run}
                  disabled={actions.add.isPending}
                  data-setting-review={main.run === backUp ? 'create-backup' : undefined}
                >
                  <span>{main.label}</span>
                </Button>
              ) : null}
              <Button
                variant="outline"
                data-ml-enter=""
                aria-label={`Enter ${MEMORY_LANE}`}
                disabled={moments.length === 0}
                onClick={(event) => open(null, event.currentTarget)}
              >
                <span>
                  Enter<span className="mlc-wide"> {MEMORY_LANE}</span>
                </span>
              </Button>
            </>
          }
          facts={
            history && place ? (
              <>
                {fact('place', place.value, place.label, placeIcon, amberPlace)}
                {fact(
                  'schedule',
                  history.schedule.every === 'never' ? 'Off' : scheduleLabel(history.schedule),
                  zone && history.schedule.every !== 'never' ? `Schedule · ${zone}` : 'Schedule',
                  IconClock,
                )}
                {history.locked
                  ? fact('key', 'Locked', 'Recovery key', IconLock, true)
                  : history.keySaved === null
                    ? null
                    : fact('key', history.keySaved ? 'Saved' : 'Not saved', 'Recovery key', IconKey, !history.keySaved)}
              </>
            ) : null
          }
          notice={result}
        />
      )}

      {history ? (
        <>
          <Dialog open={fold === 'schedule'} onOpenChange={(on) => !on && close()}>
            <PressedDialogContent size="sm" hideClose className="mls-dialog">
              <ScheduleDialog history={history} server={server?.id} onDone={close} />
            </PressedDialogContent>
          </Dialog>
          <Dialog open={fold === 'place'} onOpenChange={(on) => !on && close()}>
            <PressedDialogContent size="sm" hideClose className="mls-dialog">
              <PlaceDialog history={history} onDone={close} />
            </PressedDialogContent>
          </Dialog>
          <Dialog open={fold === 'stop' && history.restore?.status === 'running' && history.restore.canCancel} onOpenChange={(on) => !on && close()}>
            <PressedDialogContent size="sm" hideClose className="mls-dialog">
              {history.restore ? (
                <StopDialog
                  id={history.restore.id}
                  subject={restoreSubject(source.appName, history.restore.app, history.restore.path) ?? 'the server'}
                  onDone={close}
                  onStopped={stopped}
                />
              ) : null}
            </PressedDialogContent>
          </Dialog>
          <Dialog open={fold === 'key'} onOpenChange={(on) => !on && close()}>
            <PressedDialogContent size="sm" hideClose className="mls-dialog">
              <KeyDialog history={history} onDone={close} />
            </PressedDialogContent>
          </Dialog>
        </>
      ) : null}

      {history && themed ? (
        <SheetCard heading={`${foldId}-moments`} title="Backups" tab="Backups">
          {moments.length ? (
            <div part="table" className="sheet-table">
              <table>
                <thead part="table.head">
                  <tr>
                    {['Date', 'Kind', 'Size'].map((name) => (
                      <th key={name} scope="col">
                        <span part="table.sort">{name}</span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {moments.map((moment) => (
                    <tr key={moment.id} part="row">
                      <td part="table.cell">
                        <button
                          type="button"
                          className="sheet-link"
                          disabled={!source.operator}
                          onClick={(event) => open(null, event.currentTarget, moment.id)}
                        >
                          {dayLabel(moment.at)} {time(moment.at)}
                        </button>
                      </td>
                      <td part="table.cell">{whyLabel(moment, source.appName)}</td>
                      <td part="table.cell">{moment.addedBytes === null ? '' : size(moment.addedBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="sheet-about">No backups yet.</p>
          )}
        </SheetCard>
      ) : history ? (
        <section className="mls-moments" aria-labelledby={`${foldId}-moments`}>
          <header className="mls-moments-head">
            <h2 id={`${foldId}-moments`}>Moments</h2>
            {moments.length > PREVIEW ? <span>{moments.length} in all</span> : null}
          </header>
          {moments.length ? (
            <ul className="mls-list">
              {moments.slice(0, PREVIEW).map((moment) => {
                const shape = shapeOf(moment, moments);
                const note = shape.cutShort
                  ? 'Cut short'
                  : shape.incomplete.length
                    ? `${source.appName(shape.incomplete[0] as string)} incomplete`
                    : '';
                return (
                  <li key={moment.id} data-new={arrived.has(moment.id) ? '' : undefined}>
                    <button
                      type="button"
                      className="mls-moment"
                      disabled={!source.operator}
                      onClick={(event) => open(null, event.currentTarget, moment.id)}
                    >
                      <span className="mls-when">
                        {note ? <span className="mls-mark" aria-hidden="true" /> : null}
                        {dayLabel(moment.at)} {time(moment.at)}
                      </span>
                      <span className="mls-why">{whyLabel(moment, source.appName)}</span>
                      <span className="mls-note">{note}</span>
                      <span className="mls-stack" aria-hidden="true">
                        {moment.apps.slice(0, 5).map(({ urn }) => (
                          <AppPicture key={urn} src={source.appIcon(urn)} width={20} height={20} />
                        ))}
                        {moment.apps.length > 5 ? <span className="mls-more">+{moment.apps.length - 5}</span> : null}
                      </span>
                      <span className="mls-size">{moment.addedBytes === null ? '' : size(moment.addedBytes)}</span>
                      <IconChevronRight size={16} className="mls-chev" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mls-empty">
              {history.place.state === 'away'
                ? 'The moments on the backup disk show again when it is connected.'
                : history.place.folder
                  ? 'Moments from before stay where they were and come back when you choose that place again.'
                  : 'Your first moment appears here. Back up now, or choose a schedule.'}
            </p>
          )}
        </section>
      ) : null}

      {bring}
      {lane}
    </>
  );
}

function Foot({
  form,
  busy,
  label,
  onCancel,
  cancel = 'Cancel',
  disabled = false,
}: {
  form?: string;
  busy: boolean;
  label: string;
  onCancel: () => void;
  cancel?: string | null;
  disabled?: boolean;
}) {
  return (
    <DialogFooter>
      {cancel ? (
        <Button data-cancel type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {cancel}
        </Button>
      ) : null}
      <Button type="submit" form={form} intent="primary" disabled={busy || disabled}>
        {label}
      </Button>
    </DialogFooter>
  );
}

function StopDialog({ id, subject, onDone, onStopped }: { id: string; subject: string; onDone: () => void; onStopped: (id: string) => void }) {
  const { cancelRestore } = useHistoryActions();
  const refusal = useRefusal();
  const formId = useId();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    refusal.clear();
    cancelRestore.mutate(
      { id, credentials: credentialsOf(event.currentTarget) },
      {
        onSuccess: () => {
          onStopped(id);
          onDone();
        },
        onError: refusal.fail,
      },
    );
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Stop restoring</DialogTitle>
      </DialogHeader>
      <DialogDescription>
        <form id={`${formId}-form`} className="mls-form" onSubmit={submit}>
          <p className="mls-quiet">Orbis stops restoring {subject} and leaves it as it was before.</p>
          <BackupAccountFields id={`${formId}-account`} label="Account password" disabled={cancelRestore.isPending} problem={refusal.account} />
          {refusal.problem ? (
            <p className="mls-problem" role="alert">
              {refusal.problem}
            </p>
          ) : null}
        </form>
      </DialogDescription>
      <Foot
        form={`${formId}-form`}
        busy={cancelRestore.isPending}
        label={cancelRestore.isPending ? 'Stopping…' : 'Stop'}
        cancel="Keep going"
        onCancel={onDone}
      />
    </>
  );
}

function ScheduleDialog({ history, server, onDone }: { history: History; server: string | undefined; onDone: () => void }) {
  const { schedule: save } = useHistoryActions(server);
  const [draft, setDraft] = useState<HistorySchedule>(history.schedule);
  const [problem, setProblem] = useState<string | null>(null);
  const zone = serverClock(history.zone);
  const hhmm = `${String(draft.hour).padStart(2, '0')}:${String(draft.minute).padStart(2, '0')}`;
  const clock = useTimeField({
    value: hhmm,
    format: '24h',
    onChange: (value) => {
      if (!value) return;
      const [hour = 0, minute = 0] = value.split(':').map(Number);
      setDraft((was) => ({ ...was, hour, minute }));
    },
  });
  const id = useId();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setProblem(null);
    save.mutate(draft, { onSuccess: onDone, onError: (error) => setProblem(reason(error)) });
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Schedule</DialogTitle>
      </DialogHeader>
      <DialogDescription>
        <form id={`${id}-form`} className="mls-form" onSubmit={submit}>
          <SelectionGroup className="mls-choice" role="group" aria-label="How often">
            {(
              [
                ['never', 'Off'],
                ['day', 'Daily'],
                ['week', 'Weekly'],
              ] as const
            ).map(([every, label]) => (
              <button
                key={every}
                part="button"
                type="button"
                aria-pressed={draft.every === every}
                disabled={save.isPending}
                onClick={() => setDraft((was) => ({ ...was, every }))}
              >
                <span className="orbis-control-label">{label}</span>
              </button>
            ))}
          </SelectionGroup>
          <Grow open={draft.every !== 'never'} step={draft.every}>
            <div className="mls-fields">
              {draft.every === 'week' ? (
                <label className="mls-field" htmlFor={`${id}-day`}>
                  <span className="form-label">Day</span>
                  <select
                    id={`${id}-day`}
                    className="form-select"
                    value={draft.day}
                    disabled={save.isPending}
                    onChange={(event) => setDraft((was) => ({ ...was, day: Number(event.target.value) }))}
                  >
                    {weekdays.map((name, day) => (
                      <option key={name} value={day}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <TimeField control={clock} label="Time" id={`${id}-time`} disabled={save.isPending} />
            </div>
          </Grow>
          <p className="mls-quiet">
            {draft.every === 'never'
              ? 'Moments are only added by hand and before updates.'
              : `${zone ? `The time is in the server’s zone, ${zone}. ` : ''}Each app stops briefly during a backup.`}
          </p>
          {problem ? (
            <p className="mls-problem" role="alert">
              {problem}
            </p>
          ) : null}
        </form>
      </DialogDescription>
      <Foot form={`${id}-form`} busy={save.isPending} label={save.isPending ? 'Saving…' : 'Save'} onCancel={onDone} />
    </>
  );
}

function PlaceDialog({ history, onDone }: { history: History; onDone: () => void }) {
  const { move } = useHistoryActions();
  const { place } = history;
  const [where, setWhere] = useState<'orbis' | 'folder'>(place.folder ? 'folder' : 'orbis');
  const refusal = useRefusal();
  const { problem } = refusal;
  const [drive, toDrive] = useReducer((state: SameDisk, event: SameDiskEvent) => sameDisk(state, event), { offered: false, accepted: false });
  const id = useId();
  const keyFirst = where === 'folder' && history.keySaved === false;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const folder = where === 'folder' ? String(new FormData(form).get('folder') ?? '').trim() : null;
    refusal.clear();
    move.mutate(
      { folder, credentials: credentialsOf(form), acceptSameDisk: folder !== null && acceptsSameDisk(drive) },
      {
        onSuccess: onDone,
        onError: (error) => {
          refusal.fail(error);
          toDrive({ type: 'refused', reason: reason(error) });
        },
      },
    );
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Where moments are kept</DialogTitle>
      </DialogHeader>
      <DialogDescription>
        <form id={`${id}-form`} className="mls-form" onSubmit={submit}>
          <p className="mls-line">
            <strong>{place.folder ?? 'Next to Orbis'}</strong>
            {place.freeBytes === null ? null : <span> · {size(place.freeBytes)} free</span>}
          </p>
          {place.state === 'away' ? <p className="mls-quiet">The disk is away. New moments wait until it is back.</p> : null}
          {place.state === 'wrong' ? <p className="mls-warn">Another history is on this disk. Choose another folder.</p> : null}
          {place.state === 'full' ? <p className="mls-warn">This disk is full. Choose another folder or free some space.</p> : null}
          {place.sameDisk && place.folder ? (
            <p className="mls-warn">This folder is on the same drive as Orbis. It will not help if that drive fails.</p>
          ) : null}
          <SelectionGroup className="mls-choice" role="group" aria-label="Where to keep moments">
            <button
              part="button"
              type="button"
              aria-pressed={where === 'orbis'}
              onClick={() => {
                setWhere('orbis');
                toDrive({ type: 'changed' });
              }}
            >
              <span className="orbis-control-label">Next to Orbis</span>
            </button>
            <button part="button" type="button" aria-pressed={where === 'folder'} onClick={() => setWhere('folder')}>
              <span className="orbis-control-label">In a folder</span>
            </button>
          </SelectionGroup>
          <Grow step={keyFirst ? 'key' : where}>
            <div className="mls-form">
              {where === 'folder' ? (
                <Input
                  name="folder"
                  id={`${id}-folder`}
                  label="Folder on another disk"
                  placeholder="/mnt/backup"
                  defaultValue={place.folder ?? ''}
                  onChange={() => toDrive({ type: 'changed' })}
                  required
                  maxLength={4096}
                  disabled={move.isPending || keyFirst}
                />
              ) : null}
              {keyFirst ? (
                <p className="mls-warn">Save the recovery key first. Without it a disk with moments cannot be opened on another server.</p>
              ) : (
                <BackupAccountFields id={`${id}-account`} label="Account password" disabled={move.isPending} problem={refusal.account} />
              )}
            </div>
          </Grow>
          <p className="mls-quiet">
            {where === 'folder' ? 'Orbis makes the folder if it is missing. ' : ''}Nothing is moved. Moments from before stay where they are and come
            back when you choose that place again.
          </p>
          {problem ? (
            <p className={drive.offered ? 'mls-warn' : 'mls-problem'} role="alert">
              {problem}
            </p>
          ) : null}
          {drive.offered && where === 'folder' ? (
            <Switch
              className="mls-switch"
              checked={drive.accepted}
              disabled={move.isPending}
              onCheckedChange={(on) => toDrive({ type: 'accept', on })}
              label="Keep moments on this drive anyway"
            />
          ) : null}
        </form>
      </DialogDescription>
      <Foot form={`${id}-form`} busy={move.isPending} label={move.isPending ? 'Saving…' : 'Save'} onCancel={onDone} disabled={keyFirst} />
    </>
  );
}

function KeyDialog({ history, onDone }: { history: History; onDone: () => void }) {
  const { keySaved, unlock, beginNew } = useHistoryActions();
  const [key, setKey] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const refusal = useRefusal();
  const { problem } = refusal;
  const [copied, setCopied] = useState(false);
  const [byHand, setByHand] = useState(false);
  const shownKey = useRef<HTMLOutputElement>(null);
  const [fresh, setFresh] = useState(false);
  const id = useId();
  const form = `${id}-form`;
  const alert = problem ? (
    <p className="mls-problem" role="alert">
      {problem}
    </p>
  ) : null;

  if (history.locked) {
    const submit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const data = event.currentTarget;
      refusal.clear();
      if (fresh) beginNew.mutate(credentialsOf(data), { onSuccess: onDone, onError: refusal.fail });
      else
        unlock.mutate(
          { recoveryKey: recoveryKeyText(String(new FormData(data).get('recoveryKey') ?? '')), credentials: credentialsOf(data) },
          { onSuccess: onDone, onError: refusal.fail },
        );
    };
    const busy = unlock.isPending || beginNew.isPending;
    return (
      <>
        <DialogHeader>
          <DialogTitle>{fresh ? 'Start a new history?' : 'Unlock Memory Lane'}</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          <form id={form} className="mls-form" onSubmit={submit}>
            <Grow step={fresh ? 'new' : 'unlock'}>
              {fresh ? (
                <div className="mls-form">
                  <p className="mls-quiet">Nothing is deleted. The old history stays on the disk and opens again with its key.</p>
                  <BackupAccountFields id={`${id}-new`} label="Account password" disabled={busy} problem={refusal.account} />
                </div>
              ) : (
                <div className="mls-form">
                  <p className="mls-quiet">This server lost the key of its history. Type the recovery key you saved to open the moments again.</p>
                  <Input
                    name="recoveryKey"
                    id={`${id}-key`}
                    label="Recovery key"
                    autoComplete="off"
                    spellCheck={false}
                    required
                    maxLength={512}
                    disabled={busy}
                  />
                  <BackupAccountFields id={`${id}-unlock`} label="Account password" disabled={busy} problem={refusal.account} />
                  <button type="button" className="mls-link" onClick={() => setFresh(true)} disabled={busy}>
                    Start a new history instead
                  </button>
                </div>
              )}
            </Grow>
            {alert}
          </form>
        </DialogDescription>
        <Foot
          form={form}
          busy={busy}
          label={fresh ? (busy ? 'Starting…' : 'Start new') : busy ? 'Unlocking…' : 'Unlock'}
          cancel={fresh ? 'Back' : 'Cancel'}
          onCancel={fresh ? () => setFresh(false) : onDone}
        />
      </>
    );
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = event.currentTarget;
    refusal.clear();
    if (!key) {
      setReading(true);
      try {
        setKey(await readRecoveryKey(credentialsOf(data)));
      } catch (error) {
        refusal.fail(error);
      } finally {
        setReading(false);
      }
      return;
    }
    if (history.keySaved) return onDone();
    keySaved.mutate(String(new FormData(data).get('end') ?? '').trim(), { onSuccess: onDone, onError: refusal.fail });
  };
  const copy = async () => {
    if (!key) return;
    const done = await copyText(key);
    setCopied(done);
    setByHand(!done);
    if (done) return;
    const selection = window.getSelection();
    if (shownKey.current && selection) selection.selectAllChildren(shownKey.current);
  };
  const groups = key?.replace(/[^0-9a-z]/gi, '').match(/.{1,4}/g) ?? [];
  const busy = reading || keySaved.isPending;
  return (
    <>
      <DialogHeader>
        <DialogTitle>Recovery key</DialogTitle>
      </DialogHeader>
      <DialogDescription>
        <form id={form} className="mls-form" onSubmit={(event) => void submit(event)}>
          <p className="mls-quiet">
            {history.keySaved
              ? 'The key opens every moment, also on another server.'
              : 'Write the key down and keep it safe. Without it, nobody can open the moments if this server is lost.'}
          </p>
          <Grow step={key ? 'shown' : 'ask'}>
            {key ? (
              <div className="mls-form">
                <div className="mls-key-row">
                  <output ref={shownKey} className="mls-key" aria-label="Recovery key">
                    {groups.map((group, at) => (
                      <span key={`${at}-${group}`}>
                        {group}
                        {at < groups.length - 1 ? <span className="mls-key-dash">-</span> : null}
                      </span>
                    ))}
                  </output>
                  <Button type="button" size="sm" variant="outline" onClick={() => void copy()}>
                    {copied ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                {history.keySaved ? null : (
                  <Input
                    name="end"
                    id={`${id}-end`}
                    label="Last four characters of the key"
                    autoComplete="off"
                    spellCheck={false}
                    minLength={4}
                    maxLength={4}
                    required
                    disabled={busy}
                  />
                )}
              </div>
            ) : (
              <BackupAccountFields id={`${id}-show`} label="Account password" disabled={busy} problem={refusal.account} />
            )}
          </Grow>
          {key && byHand ? (
            <output className="mls-quiet mls-note">
              This browser does not allow copying here. The key is selected, so copy it by hand or write it down.
            </output>
          ) : null}
          {alert}
        </form>
      </DialogDescription>
      <Foot
        form={form}
        busy={busy}
        label={key ? (history.keySaved ? 'Done' : keySaved.isPending ? 'Saving…' : 'I saved it') : reading ? 'Reading…' : 'Show key'}
        cancel={key && history.keySaved ? null : 'Cancel'}
        onCancel={onDone}
      />
    </>
  );
}
