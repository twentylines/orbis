import { type FormEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { IconChevronRight, IconDatabase, IconFileZip } from '@tabler/icons-react';
import { AnimatePresence, motion } from 'framer-motion';
import { armAcceptedRestore } from '@/components/recovery-progress/operation-continuity';
import { RecoveryScene } from '@/components/recovery-progress/recovery-scene';
import { restorePresentation } from '@/components/recovery-progress/restore-presentation';
import { useRestoreDeparture } from '@/components/recovery-progress/use-restore-departure';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { useAppContext } from '@/context/app-context';
import { orbisRelease } from '@/desktop/orbis-version';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { BackupAccountFields } from '../system-backups/backup-account-fields';
import type { RestoreJob } from '../system-backups/contracts';
import { formatBackupBytes } from '../system-backups/format-backup';
import { SystemBackupsSettings } from '../system-backups/system-backups-settings';
import { checkMoment, findHistories, type HistoryMoment, openHistory, readRestore, restoreMoment } from './setup-restore-api';
import './setup-restore.css';

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { dateStyle: 'full' });
const hour = (at: number) => new Date(at).toLocaleTimeString(undefined, { timeStyle: 'short' });
const count = (apps: string[]) => (apps.length === 1 ? '1 app' : `${apps.length} apps`);
const appName = (urn: string) => {
  const name = (urn.split(':')[0] ?? urn).replaceAll('-', ' ');
  return name.charAt(0).toUpperCase() + name.slice(1);
};
const said = (error: unknown) => (error instanceof Error ? error.message : 'That did not work. Try again.');
/** The folder a person knows, without the one Orbis made in it. */
const disk = (folder: string) => folder.replace(/\/(?:orbis-history|backups\/history)$/, '') || '/';

function Row({ icon, title, detail, onClick }: { icon: ReactNode; title: string; detail: string; onClick: () => void }) {
  return (
    <li part="list.item">
      <button type="button" className="setup-restore-row" onClick={onClick}>
        {icon}
        <span>
          <strong part="list.item.label">{title}</strong>
          <span part="list.item.detail">{detail}</span>
        </span>
        <IconChevronRight size={18} aria-hidden="true" />
      </button>
    </li>
  );
}

type Props = {
  onActivityChange?: (active: boolean) => void;
  /** Filled while the page's Back button should go one step back in here. */
  back?: RefObject<(() => void) | null>;
};

export function SetupRestoreSteps({ onActivityChange, back }: Props) {
  const id = useId();
  const { user } = useAppContext();
  const reduced = useReducedMotion();
  const [folder, setFolder] = useState<string | null>(null);
  const [file, setFile] = useState(false);
  const [moment, setMoment] = useState<HistoryMoment | null>(null);
  const found = useQuery({
    queryKey: ['setup-restore', 'find'],
    queryFn: ({ signal }) => findHistories(signal),
    retry: false,
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const open = useMutation({ mutationFn: openHistory });
  const check = useMutation({ mutationFn: checkMoment });
  const restore = useMutation({
    mutationFn: restoreMoment,
    onSuccess: ({ job }) => {
      if (!job) return;
      try {
        armAcceptedRestore(job.id, sessionStorage);
      } catch {
        // The scene below follows the restore without it.
      }
    },
  });
  const started = restore.data?.job ?? null;
  const progress = useQuery({
    queryKey: ['setup-restore', 'progress', started?.id],
    queryFn: ({ signal }) => readRestore(started?.id ?? '', signal),
    enabled: started !== null,
    retry: false,
    gcTime: 0,
    refetchInterval: ({ state }) => (state.data?.job && state.data.job.status !== 'running' ? false : 3000),
  });
  const job: RestoreJob | null = progress.data?.job ?? started;
  const departure = useRestoreDeparture(job?.status === 'rolled-back' ? null : job, progress.isError);
  const working = restore.isPending || job !== null;
  useEffect(() => {
    if (!file) onActivityChange?.(working);
  }, [working, file, onActivityChange]);
  useEffect(() => () => onActivityChange?.(false), [onActivityChange]);

  const leaveMoment = () => {
    setMoment(null);
    check.reset();
    restore.reset();
  };
  const leaveFolder = () => {
    leaveMoment();
    setFolder(null);
    open.reset();
  };
  const stepBack = file ? () => setFile(false) : check.data ? leaveMoment : folder === null ? null : leaveFolder;
  useLayoutEffect(() => {
    if (!back) return;
    back.current = stepBack;
    return () => {
      back.current = null;
    };
  });

  if (file) return <SystemBackupsSettings embedded recoveryScene onActivityChange={onActivityChange} onDismiss={() => setFile(false)} />;

  const unlock = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const value = (name: string) => String(values.get(name) ?? '').trim();
    const totpCode = value('totpCode');
    open.mutate({
      folder: folder || value('folder'),
      key: value('key'),
      credentials: { password: String(values.get('password') ?? ''), ...(user?.totpEnabled ? { totpCode } : {}) },
    });
  };
  const history = open.data;
  const choose = (picked: HistoryMoment) => {
    if (!history || check.isPending) return;
    setMoment(picked);
    check.mutate({ history: history.history, moment: picked.id });
  };
  const review = moment ? check.data : undefined;
  const step = review ? 'review' : history ? 'moments' : folder === null ? 'find' : 'open';
  const scene = job ? restorePresentation(job, progress.isError) : null;
  const days = new Map<string, HistoryMoment[]>();
  for (const entry of [...(history?.moments ?? [])].sort((a, b) => b.at - a.at)) days.set(day(entry.at), [...(days.get(day(entry.at)) ?? []), entry]);

  return (
    <div className="setup-restore">
      <RecoveryScene
        open={working || departure.departing}
        variant="restore"
        title={scene?.title ?? 'Restoring'}
        status={scene?.status ?? 'Starting'}
        detail={scene?.detail}
        progress={scene?.progress}
        active={scene?.active ?? true}
        departing={departure.departing}
        actions={job?.status === 'rolled-back' ? <Button onClick={() => window.location.assign('/')}>Open Orbis</Button> : undefined}
      />
      <AnimatePresence initial={false} mode="wait">
        <motion.div
          key={step}
          className="setup-restore-step"
          initial={{ opacity: 0, x: reduced ? 0 : 16 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: reduced ? 0 : -16 }}
          transition={{ duration: reduced ? 0 : 0.2 }}
        >
          {step === 'find' ? (
            <>
              {found.isPending ? <output>Looking for backup disks…</output> : null}
              <ul part="list" className="setup-restore-list">
                {found.data?.folders.map((at) => (
                  <Row
                    key={at}
                    icon={<IconDatabase size={24} aria-hidden="true" />}
                    title="Backup disk"
                    detail={disk(at)}
                    onClick={() => setFolder(at)}
                  />
                ))}
                <Row
                  icon={<IconDatabase size={24} aria-hidden="true" />}
                  title={found.data?.folders.length ? 'Another folder' : 'Backup folder'}
                  detail={found.data?.folders.length ? 'Type where it is.' : 'No backup disk found. Connect it, or type where it is.'}
                  onClick={() => setFolder('')}
                />
                <Row
                  icon={<IconFileZip size={24} aria-hidden="true" />}
                  title="Backup file"
                  detail="A file you downloaded from Orbis."
                  onClick={() => setFile(true)}
                />
              </ul>
              {found.isError ? <InlineFeedback>{said(found.error)}</InlineFeedback> : null}
            </>
          ) : null}
          {step === 'open' ? (
            <form className="setup-restore-form" onSubmit={unlock}>
              {folder ? (
                <p>{disk(folder)}</p>
              ) : (
                <Input name="folder" id={`${id}-folder`} label="Folder" placeholder="/mnt/backup" autoComplete="off" spellCheck={false} required />
              )}
              <Input
                name="key"
                id={`${id}-key`}
                className="setup-restore-key"
                label="Recovery key"
                placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                maxLength={100}
                required
                disabled={open.isPending}
              />
              <BackupAccountFields id={id} label="Your password on this server" disabled={open.isPending} />
              {open.isError ? <InlineFeedback>{said(open.error)}</InlineFeedback> : null}
              <div className="setup-restore-actions">
                <Button type="submit" intent="primary" loading={open.isPending}>
                  Open
                </Button>
              </div>
            </form>
          ) : null}
          {step === 'moments' ? (
            <>
              {history?.moments.length ? null : <p>There is nothing in this backup yet.</p>}
              {[...days].map(([title, moments]) => (
                <section key={title} className="setup-restore-day">
                  <h3>{title}</h3>
                  <ul part="list" className="setup-restore-moments">
                    {moments.map((entry) => (
                      <li key={entry.id} part="list.item">
                        <button
                          type="button"
                          className="setup-restore-row"
                          aria-busy={(check.isPending && moment?.id === entry.id) || undefined}
                          disabled={check.isPending}
                          onClick={() => choose(entry)}
                        >
                          <strong part="list.item.label">{hour(entry.at)}</strong>
                          <span part="list.item.detail">
                            {[entry.serverName, count(entry.apps), entry.bytes === null ? null : formatBackupBytes(entry.bytes)]
                              .filter(Boolean)
                              .join(', ')}
                            {entry.whole ? null : '. Some apps are missing.'}
                          </span>
                          <IconChevronRight size={18} aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
              {check.isPending ? <output>Checking this backup…</output> : null}
              {check.isError ? <InlineFeedback>{said(check.error)}</InlineFeedback> : null}
            </>
          ) : null}
          {step === 'review' && review && moment && history ? (
            <form
              className="setup-restore-form"
              onSubmit={(event) => {
                event.preventDefault();
                restore.mutate({ history: history.history, moment: moment.id, confirmation: 'replace-server' });
              }}
            >
              <dl className="setup-restore-review">
                <div>
                  <dt>Saved</dt>
                  <dd>
                    {day(moment.at)}, {hour(moment.at)}
                  </dd>
                </div>
                <div>
                  <dt>Orbis</dt>
                  <dd>{orbisRelease(review.version)}</dd>
                </div>
                <div>
                  <dt>Size</dt>
                  <dd>{formatBackupBytes(review.bytes)}</dd>
                </div>
                <div>
                  <dt>Apps</dt>
                  <dd>{review.apps.length ? review.apps.map(appName).join(', ') : 'None'}</dd>
                </div>
              </dl>
              {review.gone.length ? (
                <InlineFeedback>These apps are on this server and will be removed: {review.gone.map(appName).join(', ')}.</InlineFeedback>
              ) : null}
              {review.media ? null : <p>Your media folder is not in this backup. What is on the disk stays there.</p>}
              {review.notes.map((note) => (
                <p key={note}>{note}</p>
              ))}
              <p>This replaces what is on this server now. Afterwards you sign in with the account from the backup.</p>
              {restore.isError ? <InlineFeedback>{said(restore.error)}</InlineFeedback> : null}
              <div className="setup-restore-actions">
                <Button type="submit" intent="primary" loading={working}>
                  Restore
                </Button>
              </div>
            </form>
          ) : null}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
