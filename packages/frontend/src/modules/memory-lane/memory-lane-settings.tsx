import './memory-lane-settings.css';
import { IconAlertTriangle, IconCheck, IconChevronRight, IconClock, IconDeviceFloppy, IconKey, IconLock, IconServer } from '@tabler/icons-react';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { TimeField, useTimeField } from '@/components/ui/TimeField/TimeField';
import { useWindowVisible } from '@/desktop/window-visibility';
import type { BackupCredentials } from '../system-backups/backup-api';
import { BackupAccountFields } from '../system-backups/backup-account-fields';
import { readRecoveryKey, type HistorySchedule, type HistorySnapshot } from '../history/history-api';
import { useHistory, useHistoryActions } from '../history/use-history';
import { useMemoryLaneOpener } from './enter-memory-lane';
import { shapeOf } from './lane-model';
import { ago, dayLabel, nextLabel, scheduleLabel, size, time, whyLabel } from './lane-words';
import { MemoryLaneTile } from './memory-lane-icon';
import { MEMORY_LANE } from './memory-lane-name';
import { useOrbisLaneSource } from './orbis-lane-source';

type History = Extract<HistorySnapshot, { available: true }>;
type Fold = 'schedule' | 'place' | 'key';
type Tone = 'danger' | 'warning' | undefined;
type Status = { tone: Tone; text: string; tail?: string; value?: string; action?: { label: string; run: () => void } };

const PREVIEW = 5;
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const reason = (error: unknown) => (error instanceof Error && error.message ? error.message : 'This did not work. Try again.');
const credentialsOf = (form: HTMLFormElement): BackupCredentials => {
  const data = new FormData(form);
  const totpCode = String(data.get('totpCode') ?? '').trim();
  return { password: String(data.get('password') ?? ''), ...(totpCode ? { totpCode } : {}) };
};

function placeLabel(history: History) {
  const { place } = history;
  const free = place.freeBytes === null ? '' : ` · ${size(place.freeBytes)} free`;
  if (!place.folder) return `Next to Orbis${free}`;
  if (place.state === 'away') return 'Backup disk away';
  if (place.state === 'wrong') return 'Another history on the disk';
  if (place.state === 'full') return 'Backup disk full';
  return `Backup disk${free}`;
}

/** The Memory Lane page in Settings: how the history is doing, the newest moments, and its settings. */
export function MemoryLaneSettings({ older }: { older: ReactNode }) {
  const visible = useWindowVisible();
  const query = useHistory(visible);
  const actions = useHistoryActions();
  const source = useOrbisLaneSource(visible);
  const { open, lane } = useMemoryLaneOpener(source);
  const [fold, setFold] = useState<Fold | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const foldId = useId();
  const data = query.data;
  const history = data?.available ? data : undefined;

  const toggle = (next: Fold) => setFold((now) => (now === next ? null : next));
  const backUp = () => {
    setFeedback(null);
    actions.add.mutate(undefined, { onError: (error) => setFeedback(reason(error)) });
  };
  const cancel = (id: string) => actions.cancel.mutate(id, { onError: (error) => setFeedback(reason(error)) });

  const status = ((): Status => {
    if (query.isPending) return { tone: undefined, text: 'Reading the history…' };
    if (query.error) return { tone: 'danger', text: query.error.message, action: { label: 'Try again', run: () => void query.refetch() } };
    if (!history) return { tone: undefined, text: 'This server runs an older Orbis without Memory Lane. Update Orbis to use it.' };
    if (feedback) return { tone: 'danger', text: feedback };
    const { restore, run, place, moments } = history;
    if (restore?.status === 'rolled-back')
      return {
        tone: 'warning',
        text: `Went back to how it was before: ${restore.message}`,
        action: { label: 'Choose another', run: () => open(restore.app, null, restore.moment) },
      };
    if (history.locked)
      return { tone: 'warning', text: 'Locked. It needs its recovery key.', action: { label: 'Unlock', run: () => setFold('key') } };
    if (place.state === 'wrong')
      return {
        tone: 'warning',
        text: 'Another history is on the backup disk. Choose another folder.',
        action: { label: 'Choose folder', run: () => setFold('place') },
      };
    if (place.state === 'full')
      return {
        tone: 'warning',
        text: 'The backup disk is full. New moments cannot be added.',
        action: { label: 'Choose folder', run: () => setFold('place') },
      };
    if (run?.status === 'failed') {
      const good = moments.find((moment) => moment.whole && moment.apps.every(({ complete }) => complete));
      return {
        tone: 'danger',
        text: `Last backup failed: ${run.message}`,
        tail: good ? ` · last good ${dayLabel(good.at).toLowerCase()} ${time(good.at)}` : undefined,
        action: { label: 'Try again', run: backUp },
      };
    }
    if (history.problem) return { tone: 'warning', text: history.problem };
    if (run?.status === 'running')
      return {
        tone: undefined,
        text: `Backing up · ${run.message} · apps keep running`,
        value: run.percent === null ? undefined : `${Math.min(99, Math.round(run.percent))}%`,
        action: { label: 'Cancel', run: () => cancel(run.id) },
      };
    if (restore?.status === 'running')
      return {
        tone: undefined,
        text: `Putting back ${restore.app ? source.appName(restore.app) : 'the whole server'}`,
        value: restore.percent === null ? undefined : `${Math.min(99, Math.round(restore.percent))}%`,
        action: restore.canCancel ? { label: 'Cancel', run: () => cancel(restore.id) } : undefined,
      };
    if (place.state === 'away') return { tone: undefined, text: 'The backup disk is away. New moments wait until it is back.' };
    if (history.keySaved === false) return { tone: undefined, text: 'The recovery key is not saved yet.' };
    const last = moments[0];
    if (!last) return { tone: undefined, text: 'Nothing saved yet' };
    return { tone: undefined, text: `Safe · last moment ${ago(last.at)}`, tail: history.next ? ` · next ${nextLabel(history.next)}` : undefined };
  })();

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

  const chip = (id: Fold, label: string, Icon: typeof IconClock, amber = false) => (
    <Button
      size="sm"
      variant="outline"
      className="mls-chip"
      data-tone={amber ? 'amber' : undefined}
      aria-expanded={fold === id}
      aria-controls={`${foldId}-${id}`}
      onClick={() => toggle(id)}
    >
      <Icon size={16} aria-hidden="true" />
      <span>{label}</span>
    </Button>
  );

  const moments = history?.moments ?? [];
  return (
    <div className="mls">
      <section id="setting-memory-lane" className="mls-pin" data-tone={status.tone} aria-label={`${MEMORY_LANE} status`}>
        <div className="mls-row">
          <MemoryLaneTile size={32} />
          <h2 className="mls-title">{MEMORY_LANE}</h2>
          <p className="mls-sentence" aria-live="polite">
            {status.tone ? <IconAlertTriangle size={16} className="mls-glyph" aria-hidden="true" /> : null}
            <span className="mls-text">
              <span className="mls-main">{status.text}</span>
              {status.tail ? <span className="mls-tail">{status.tail}</span> : null}
            </span>
            {status.value ? <span className="mls-value">{status.value}</span> : null}
          </p>
          {primary}
        </div>
        <div className="mls-row mls-status">
          <Button
            size="sm"
            variant="outline"
            className="ml-enter"
            data-ml-enter=""
            disabled={!history || moments.length === 0}
            onClick={(event) => open(null, event.currentTarget)}
          >
            <MemoryLaneTile size={18} />
            <span>Enter {MEMORY_LANE}</span>
          </Button>
          {history ? (
            <>
              {chip(
                'place',
                placeLabel(history),
                history.place.folder ? IconDeviceFloppy : IconServer,
                ['wrong', 'full'].includes(history.place.state ?? ''),
              )}
              {chip('schedule', scheduleLabel(history.schedule), IconClock)}
              {history.locked
                ? chip('key', 'Locked · needs key', IconLock, true)
                : history.keySaved === null
                  ? null
                  : chip('key', history.keySaved ? 'Recovery key' : 'Key not saved', IconKey, !history.keySaved)}
            </>
          ) : null}
        </div>
        {progress === undefined ? null : (
          <div className="mls-track" aria-hidden="true">
            <div
              className="mls-bar"
              data-unknown={progress === null ? '' : undefined}
              style={progress === null ? undefined : { width: `${Math.min(99, progress)}%` }}
            />
          </div>
        )}
      </section>

      {history && fold ? (
        <section
          id={`${foldId}-${fold}`}
          className="mls-fold"
          aria-label={{ schedule: 'Schedule', place: 'Where moments are kept', key: 'Recovery key' }[fold]}
        >
          {fold === 'schedule' ? <ScheduleFold history={history} /> : null}
          {fold === 'place' ? <PlaceFold history={history} /> : null}
          {fold === 'key' ? <KeyFold history={history} /> : null}
        </section>
      ) : null}

      {history ? (
        <section className="mls-moments" aria-labelledby={`${foldId}-moments`}>
          <header className="mls-moments-head">
            <h3 id={`${foldId}-moments`}>Moments</h3>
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
                  <li key={moment.id}>
                    <button
                      type="button"
                      className="mls-moment"
                      disabled={!source.operator}
                      onClick={(event) => open(null, event.currentTarget, moment.id)}
                    >
                      <span className="mls-mark" data-shape={shape.whole && !shape.incomplete.length ? 'whole' : 'part'} aria-hidden="true" />
                      <span className="mls-when">
                        {dayLabel(moment.at)} {time(moment.at)}
                      </span>
                      <span className="mls-why">{whyLabel(moment, source.appName)}</span>
                      <span className="mls-stack" aria-hidden="true">
                        {moment.apps.slice(0, 5).map(({ urn }) => (
                          <img key={urn} src={source.appIcon(urn)} alt="" width={20} height={20} />
                        ))}
                        {moment.apps.length > 5 ? <span className="mls-more">+{moment.apps.length - 5}</span> : null}
                      </span>
                      <span className="mls-note">{note}</span>
                      <span className="mls-size">{moment.addedBytes === null ? '' : size(moment.addedBytes)}</span>
                      <IconChevronRight size={16} className="mls-chev" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mls-empty">Your first moment appears here. Back up now, or choose a schedule.</p>
          )}
        </section>
      ) : null}

      <details className="mls-older" open={data !== undefined && !history ? true : undefined}>
        <summary>
          <IconChevronRight size={16} className="mls-disc" aria-hidden="true" />
          <span>Older backups and transfers</span>
        </summary>
        <div className="mls-older-body">{older}</div>
      </details>
      {lane}
    </div>
  );
}

function ScheduleFold({ history }: { history: History }) {
  const { schedule: save } = useHistoryActions();
  const [saved, setSaved] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const current = history.schedule;
  const hhmm = `${String(current.hour).padStart(2, '0')}:${String(current.minute).padStart(2, '0')}`;
  const choose = (change: Partial<HistorySchedule>) => {
    setSaved(false);
    setProblem(null);
    save.mutate({ ...current, ...change }, { onSuccess: () => setSaved(true), onError: (error) => setProblem(reason(error)) });
  };
  const clock = useTimeField({
    value: hhmm,
    format: '24h',
    onChange: (value) => {
      if (!value) return;
      const [hour, minute] = value.split(':').map(Number);
      if (hour !== current.hour || minute !== current.minute) choose({ hour, minute });
    },
  });
  const id = useId();
  return (
    <div className="mls-fold-body">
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
            aria-pressed={current.every === every}
            disabled={save.isPending}
            onClick={() => choose({ every })}
          >
            <span className="orbis-control-label">{label}</span>
          </button>
        ))}
      </SelectionGroup>
      {current.every === 'never' ? null : (
        <div className="mls-fields">
          {current.every === 'week' ? (
            <label className="mls-field" htmlFor={`${id}-day`}>
              <span className="form-label">Day</span>
              <select
                id={`${id}-day`}
                className="form-select"
                value={current.day}
                disabled={save.isPending}
                onChange={(event) => choose({ day: Number(event.target.value) })}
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
      )}
      <p className="mls-quiet" aria-live="polite">
        {problem ? (
          <span className="mls-problem">{problem}</span>
        ) : saved ? (
          <>
            <IconCheck size={14} aria-hidden="true" /> Saved{history.next ? `. Next moment ${nextLabel(history.next)}.` : '.'}
          </>
        ) : history.next ? (
          `Next moment ${nextLabel(history.next)}.`
        ) : (
          'Moments are only added by hand and before updates.'
        )}
      </p>
    </div>
  );
}

function PlaceFold({ history }: { history: History }) {
  const { move } = useHistoryActions();
  const { place } = history;
  const [where, setWhere] = useState<'orbis' | 'folder'>(place.folder ? 'folder' : 'orbis');
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const id = useId();
  const keyFirst = where === 'folder' && history.keySaved === false;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const folder = where === 'folder' ? String(new FormData(form).get('folder') ?? '').trim() : null;
    setProblem(null);
    setDone(false);
    move.mutate(
      { folder, credentials: credentialsOf(form) },
      {
        onSuccess: () => {
          setDone(true);
          form.reset();
        },
        onError: (error) => setProblem(reason(error)),
      },
    );
  };
  return (
    <form className="mls-fold-body" onSubmit={submit}>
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
        <button part="button" type="button" aria-pressed={where === 'orbis'} onClick={() => setWhere('orbis')}>
          <span className="orbis-control-label">Next to Orbis</span>
        </button>
        <button part="button" type="button" aria-pressed={where === 'folder'} onClick={() => setWhere('folder')}>
          <span className="orbis-control-label">In a folder</span>
        </button>
      </SelectionGroup>
      {where === 'folder' ? (
        <Input
          name="folder"
          id={`${id}-folder`}
          label="Folder on another disk"
          placeholder="/mnt/backup"
          defaultValue={place.folder ?? ''}
          required
          maxLength={4096}
          disabled={move.isPending || keyFirst}
        />
      ) : null}
      {keyFirst ? (
        <p className="mls-warn">Save the recovery key first. Without it a disk with moments cannot be opened on another server.</p>
      ) : (
        <BackupAccountFields id={`${id}-account`} label="Account password" disabled={move.isPending} />
      )}
      <p className="mls-quiet">Nothing is moved. Moments from before stay where they are and come back when you choose that place again.</p>
      {problem ? <p className="mls-problem">{problem}</p> : null}
      {done ? (
        <p className="mls-quiet" aria-live="polite">
          <IconCheck size={14} aria-hidden="true" /> Saved.
        </p>
      ) : null}
      <div className="mls-actions">
        <Button type="submit" size="sm" intent="primary" disabled={move.isPending || keyFirst}>
          {move.isPending ? 'Saving…' : 'Save place'}
        </Button>
      </div>
    </form>
  );
}

function KeyFold({ history }: { history: History }) {
  const { keySaved, unlock, beginNew } = useHistoryActions();
  const [key, setKey] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [fresh, setFresh] = useState(false);
  const id = useId();

  if (history.locked) {
    const submitUnlock = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const form = event.currentTarget;
      const recoveryKey = String(new FormData(form).get('recoveryKey') ?? '').trim();
      setProblem(null);
      unlock.mutate({ recoveryKey, credentials: credentialsOf(form) }, { onError: (error) => setProblem(reason(error)) });
    };
    const submitNew = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setProblem(null);
      beginNew.mutate(credentialsOf(event.currentTarget), { onError: (error) => setProblem(reason(error)) });
    };
    return fresh ? (
      <form className="mls-fold-body" onSubmit={submitNew}>
        <p className="mls-line">
          <strong>Start a new history</strong>
        </p>
        <p className="mls-quiet">Nothing is deleted. The old history stays on the disk and opens again with its key.</p>
        <BackupAccountFields id={`${id}-new`} label="Account password" disabled={beginNew.isPending} />
        {problem ? <p className="mls-problem">{problem}</p> : null}
        <div className="mls-actions">
          <Button type="button" size="sm" variant="outline" onClick={() => setFresh(false)} disabled={beginNew.isPending}>
            Back
          </Button>
          <Button type="submit" size="sm" intent="primary" disabled={beginNew.isPending}>
            {beginNew.isPending ? 'Starting…' : 'Start a new history'}
          </Button>
        </div>
      </form>
    ) : (
      <form className="mls-fold-body" onSubmit={submitUnlock}>
        <p className="mls-quiet">This server lost the key of its history. Type the recovery key you saved to open the moments again.</p>
        <Input
          name="recoveryKey"
          id={`${id}-key`}
          label="Recovery key"
          autoComplete="off"
          spellCheck={false}
          required
          maxLength={512}
          disabled={unlock.isPending}
        />
        <BackupAccountFields id={`${id}-unlock`} label="Account password" disabled={unlock.isPending} />
        {problem ? <p className="mls-problem">{problem}</p> : null}
        <div className="mls-actions">
          <Button type="button" size="sm" variant="ghost" onClick={() => setFresh(true)} disabled={unlock.isPending}>
            Start a new history…
          </Button>
          <Button type="submit" size="sm" intent="primary" disabled={unlock.isPending}>
            {unlock.isPending ? 'Unlocking…' : 'Unlock'}
          </Button>
        </div>
      </form>
    );
  }

  const show = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setProblem(null);
    setReading(true);
    try {
      setKey(await readRecoveryKey(credentialsOf(event.currentTarget)));
    } catch (error) {
      setProblem(reason(error));
    } finally {
      setReading(false);
    }
  };
  const confirm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const end = String(new FormData(event.currentTarget).get('end') ?? '').trim();
    setProblem(null);
    keySaved.mutate(end, { onError: (error) => setProblem(reason(error)) });
  };
  const copy = async () => {
    if (!key) return;
    try {
      await navigator.clipboard.writeText(key);
      setCopied(true);
    } catch {
      setProblem('Copying is not allowed here. Select the key and copy it by hand.');
    }
  };
  const groups = key?.replace(/[^0-9a-z]/gi, '').match(/.{1,4}/g) ?? [];
  return (
    <div className="mls-fold-body">
      <p className="mls-quiet">
        {history.keySaved
          ? 'The key is saved. It opens every moment, also on another server. You can show it again.'
          : 'Write the key down and keep it safe. Without it, nobody can open the moments if this server is lost.'}
      </p>
      {key ? (
        <>
          <output className="mls-key" aria-label="Recovery key">
            {groups.map((group, at) => (
              <span key={`${at}-${group}`}>{group}</span>
            ))}
          </output>
          <div className="mls-actions mls-actions-start">
            <Button type="button" size="sm" variant="outline" onClick={() => void copy()}>
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        </>
      ) : (
        <form className="mls-inline" onSubmit={show}>
          <BackupAccountFields id={`${id}-show`} label="Account password" disabled={reading} />
          <div className="mls-actions">
            <Button
              type="submit"
              size="sm"
              variant={history.keySaved ? 'outline' : 'default'}
              intent={history.keySaved ? undefined : 'primary'}
              disabled={reading}
            >
              {reading ? 'Reading…' : 'Show key'}
            </Button>
          </div>
        </form>
      )}
      {history.keySaved ? null : (
        <form className="mls-inline" onSubmit={confirm}>
          <Input
            name="end"
            id={`${id}-end`}
            label="Last four characters of the key"
            autoComplete="off"
            spellCheck={false}
            minLength={4}
            maxLength={4}
            required
            disabled={keySaved.isPending}
          />
          <div className="mls-actions">
            <Button type="submit" size="sm" intent={key ? 'primary' : undefined} variant={key ? 'default' : 'outline'} disabled={keySaved.isPending}>
              {keySaved.isPending ? 'Saving…' : 'I saved it'}
            </Button>
          </div>
        </form>
      )}
      {problem ? <p className="mls-problem">{problem}</p> : null}
    </div>
  );
}
