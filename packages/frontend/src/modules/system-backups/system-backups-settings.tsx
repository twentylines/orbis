import { orbisRelease } from '@/desktop/orbis-version';
import { BackupAccountFields } from './backup-account-fields';
import { backupEncryptionPassphrase } from './backup-encryption-fields';
import { useRestoreDeparture } from '@/components/recovery-progress/use-restore-departure';
import { armAcceptedRestore, clearMatchingRestoreContinuity, operationContinuityStorage } from '@/components/recovery-progress/operation-continuity';
import { readOperationStatus } from '@/components/recovery-progress/operation-status';
import { RecoveryScene } from '@/components/recovery-progress/recovery-scene';
import { measuredPercent, restorePresentation } from '@/components/recovery-progress/restore-presentation';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { SettingsHeaderAction, useSettingsHeaderActionAvailable } from '@/modules/settings/pages/settings-save';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { Grow } from '@/components/ui/Grow/Grow';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { RecoveryProgress } from '@/components/recovery-progress/recovery-progress';
import { Alert, InlineFeedback } from '@/components/ui/Alert/Alert';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { formatBackupBytes } from './format-backup';
import {
  BackupApiError,
  backupRequest,
  createImport,
  importSavedBackup,
  downloadBackup,
  readBackups,
  uploadBackup,
  type BackupCredentials,
} from './backup-api';
import {
  backupPollingInterval,
  canRestore,
  savedBackupEligible,
  restoreJobSchema,
  restoreStatusSchema,
  importJobSchema,
  importRunning,
  type BackupReview,
  type ExportJob,
  type ImportJob,
  type RestoreJob,
} from './contracts';
import { isAcceptedRestoreReconnect, shouldStopBackupStatusPolling } from './backup-reconnection';
import { restoreAfterReview, reviewForRestore, submitRestore } from './review-for-restore';
import { backupFileFamily } from './backup-file-family';
import { SettingsBundleSettings } from './settings-bundle-settings';
import { acceptRestoreAttempt, beginRestoreAttempt, restoreCanResume, restoreForAttempt, type RestoreAttempt } from './restore-attempt';
import { accountSecurityKey, readAccountSecurity } from '@/desktop/account-security-api';
import { cancelImportBeforeRestore } from './cancel-backup-preparation';
import { BackupRemoveTrigger, BackupRemovalConfirmation, type BackupRemovalTarget } from './backup-removal-confirmation';
import type { BackupRemovalRect } from './backup-removal-position';
import './system-backups-settings.css';

type Action =
  | { kind: 'upload' }
  | { kind: 'review'; job: ImportJob }
  | { kind: 'restore'; job: ImportJob }
  | { kind: 'download'; job: ExportJob }
  | { kind: 'cancel-restore' | 'reuse'; job: RestoreJob };
const stageLabels: Record<string, string> = {
  preparing: 'Preparing',
  database: 'Processing database',
  copying: 'Copying app data',
  encrypting: 'Encrypting archive',
  complete: 'Complete',
  upload: 'Uploading',
  inspecting: 'Checking files',
};
const actionLabels = {
  upload: 'Upload encrypted backup',
  review: 'Verify backup',
  reuse: 'Restore saved backup',
  restore: 'Restore backup',
  download: 'Download encrypted backup',
  'cancel-restore': 'Stop restore',
};

const submitLabels: Record<Action['kind'], string> = {
  upload: 'Restore',
  review: 'Restore',
  reuse: 'Restore',
  restore: 'Restore',
  download: 'Download',
  'cancel-restore': 'Stop',
};

export function BackupDownloadReady({
  job,
  disabled,
  onDownload,
}: {
  job: ExportJob;
  disabled: boolean;
  onDownload: (opener: HTMLButtonElement) => void;
}) {
  if (job.status !== 'succeeded') return null;
  return (
    <div className="system-backups-download-ready">
      <p>{job.local ? 'This backup has no password. Anyone with the file can open it.' : 'Save the encrypted backup to your computer.'}</p>
      <Button type="button" intent="primary" disabled={disabled} onClick={(event) => onDownload(event.currentTarget)}>
        Download
      </Button>
    </div>
  );
}

const exportName = (job: ExportJob) => [new Date(job.createdAt).toLocaleString(), job.label].filter(Boolean).join(' · ');

type BackupField = 'password' | 'totpCode' | 'passphrase' | 'confirmation' | 'file';
export class BackupFormError extends Error {
  constructor(
    public readonly field: BackupField,
    message: string,
  ) {
    super(message);
  }
}
type ProofOptions = { kind: Action['kind']; uploadFromServer?: boolean; restoreProofRequired?: boolean; backupProofRequired?: boolean };
const proofNeeded = ({ kind, uploadFromServer, restoreProofRequired, backupProofRequired }: ProofOptions) =>
  Boolean(kind === 'download' ? backupProofRequired : restoreProofRequired || (uploadFromServer && backupProofRequired));

export function prepareBackupSubmission(
  form: Pick<HTMLFormElement, 'querySelectorAll'>,
  values: FormData,
  options: ProofOptions & { totpEnabled: boolean; fileValid: boolean; restoreValid: boolean; unlocked?: boolean },
) {
  const password = values.get('password');
  const code = values.get('totpCode');
  const needsCredentials = proofNeeded(options);
  if (needsCredentials && (typeof password !== 'string' || !password.length || password.length > 1024))
    throw new BackupFormError('password', 'Enter this server’s current account password.');
  if (needsCredentials && (options.totpEnabled || (code !== null && code !== '')) && (typeof code !== 'string' || !/^\d{6}$/.test(code)))
    throw new BackupFormError('totpCode', 'Enter the six-digit authentication code for this account.');
  let passphrase = '';
  if (!options.unlocked && ['review', 'upload', 'reuse'].includes(options.kind)) {
    if (needsCredentials && !values.get('passphrase') && password !== null) values.set('passphrase', password);
    if (typeof values.get('passphrase') !== 'string') throw new BackupFormError('passphrase', 'Enter the backup key.');
    try {
      passphrase = backupEncryptionPassphrase(values, 'review', false);
    } catch (error) {
      throw new BackupFormError('passphrase', error instanceof Error ? error.message : 'Check the backup key.');
    }
  }
  if (options.kind === 'upload' && !options.fileValid) throw new BackupFormError('file', 'Choose a complete encrypted Orbis backup file.');
  if (options.kind === 'restore' && !options.restoreValid) throw new BackupFormError('confirmation', 'Verify this backup again before restoring.');
  for (const field of form.querySelectorAll<HTMLInputElement>('input[type="password"], input[name="totpCode"]')) field.value = '';
  return {
    credentials: {
      password: needsCredentials && typeof password === 'string' ? password : '',
      ...(needsCredentials && typeof code === 'string' && code ? { totpCode: code } : {}),
    } satisfies BackupCredentials,
    passphrase,
  };
}

function Review({ review }: { review: BackupReview }) {
  const reasons = {
    'runtipi-version': 'Runtipi base differs',
    'newer-orbis': 'Backup needs a newer Orbis version',
    'unknown-orbis-version': 'Orbis version could not be compared',
    'volume-restore-support': 'This version of Orbis cannot restore all the app data in this backup.',
  };
  return (
    <div className="system-backups-review">
      <dl>
        <div>
          <dt>Created</dt>
          <dd>{new Date(review.createdAt).toLocaleString()}</dd>
        </div>
        <div>
          <dt>Versions</dt>
          <dd>
            {orbisRelease(review.orbisVersion)} · Runtipi base {review.runtipiVersion}
          </dd>
        </div>
        <div>
          <dt>Contents</dt>
          <dd>
            {review.appCount} apps · {review.fileCount.toLocaleString()} files · {formatBackupBytes(review.expandedBytes)}
          </dd>
        </div>
        <div>
          <dt>Architecture</dt>
          <dd>
            {review.architecture}
            {review.compatibility.architectureChanged ? ' · differs from this server' : ''}
          </dd>
        </div>
        <div>
          <dt>Database</dt>
          <dd>
            {review.databaseValidation === 'validated' ? 'Verified' : 'Awaiting verification'}
            {review.databaseRecords !== undefined ? ` · ${review.databaseRecords.toLocaleString()} records` : ''}
          </dd>
        </div>
      </dl>
      {review.compatibility.blockers.map((reason) => (
        <p role="alert" key={reason}>
          {reasons[reason]}
        </p>
      ))}
      {review.hostIdentityPolicy === 'preserve-destination' ? (
        <Alert className="system-backups-review-disclosure" role="note" variant="info">
          Network access and cluster membership stay with this server. Review settings sync after restoring accounts.
        </Alert>
      ) : null}
      <p>
        External bind mounts and host-specific settings need separate review. This archive does not include data outside Orbis’s managed backup roots.
      </p>
      <details>
        <summary>Manifest checksum</summary>
        <code>{review.manifestSha256}</code>
      </details>
    </div>
  );
}

type BackupSettingsProps = {
  /** Lists saved full backups in Settings. Every other use restores one. */
  downloadsOnly?: boolean;
  recoveryScene?: boolean;
  embedded?: boolean;
  initialImportId?: string;
  onActivityChange?: (active: boolean) => void;
  onDismiss?: () => void;
  initialFile?: File;
  onReturn?: () => void;
};

export function SystemBackupsSettings({
  downloadsOnly = false,
  recoveryScene = false,
  embedded = false,
  initialImportId,
  onActivityChange,
  onDismiss,
  initialFile,
  onReturn,
}: BackupSettingsProps = {}) {
  const id = useId();
  const reduced = useReducedMotion();
  const hasSettingsHeaderActions = useSettingsHeaderActionAvailable();
  const { user } = useAppContext();
  const accountSecurity = useQuery({
    queryKey: accountSecurityKey(user.id),
    queryFn: ({ signal }) => readAccountSecurity(signal),
    enabled: user.operator,
    retry: false,
  });
  const visible = useWindowVisible();
  const status = useQuery({
    queryKey: ['orbis-full-backups', user?.id],
    queryFn: ({ signal }) => readBackups(signal),
    enabled: visible && user?.operator === true,
    retry: false,
    refetchInterval: ({ state }) => !shouldStopBackupStatusPolling(state.error, state.data) && backupPollingInterval(state.data, visible),
    refetchIntervalInBackground: false,
  });
  const [action, setAction] = useState<Action | null>(() => (initialFile || (embedded && !initialImportId) ? { kind: 'upload' } : null));
  const [restoreSource, setRestoreSource] = useState<'upload' | 'server'>('upload');
  const [savedBackupId, setSavedBackupId] = useState('');
  const [file, setFile] = useState<File | null>(initialFile ?? null);
  const [fileUnlocked, setFileUnlocked] = useState(false);
  const [settingsFile, setSettingsFile] = useState<File | null>(null);
  const fileGeneration = useRef(0);
  const [wizardOpen, setWizardOpen] = useState(Boolean(initialFile) && !embedded);
  const [restoreAttempt, setRestoreAttempt] = useState<RestoreAttempt | null>(null);
  const [, setRestoreSettled] = useState(0);
  const [wizardJob, setWizardJob] = useState<{ kind: 'export' | 'import'; id: string } | null>(null);
  const [wizardPurpose, setWizardPurpose] = useState<Action['kind'] | null>(initialFile ? 'upload' : null);
  const [busy, setBusy] = useState(false);
  const [stoppingPreparation, setStoppingPreparation] = useState(false);
  const [dismissedRestoreId, setDismissedRestoreId] = useState<string | null>(null);
  const [guidedImportCleared, setGuidedImportCleared] = useState(false);
  const [removal, setRemoval] = useState<BackupRemovalTarget | null>(null);
  const [removalError, setRemovalError] = useState<string | null>(null);
  const [removalAnchorRect, setRemovalAnchorRect] = useState<BackupRemovalRect | null>(null);
  const removalAnchor = useRef<HTMLElement | null>(null);
  const removalFallback = useRef<HTMLElement | null>(null);
  const removalDeleted = useRef(false);
  const removalActive = useRef(false);
  const section = useRef<HTMLElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [upload, setUpload] = useState<{ completed: number; total: number; confirmed: boolean } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const downloadCleanup = useRef<(() => void) | null>(null);
  const credentialsForm = useRef<HTMLFormElement | null>(null);
  const filePicker = useRef<HTMLInputElement | null>(null);
  const mounted = useRef(true);
  const running = useRef(false);
  const awaitingRestore = useRef(false);
  const cancelPreparationRequested = useRef(false);
  const preparationWork = useRef<Promise<void> | null>(null);
  const retryArchiveKey = useRef<{ restoreId: string; passphrase: string } | null>(null);
  const formOpenedAt = useRef(Date.now());
  const observedReset = useRef<string | null | undefined>(undefined);
  const seededImport = useRef<string | null>(null);
  const actionOpener = useRef<HTMLElement | null>(null);
  const actionKeyboard = useRef(false);
  const clearFeedback = useCallback(() => {
    setUpload(null);
    setError(null);
    setNotice(null);
  }, []);
  const showImport = useCallback((job: ImportJob | null) => {
    setAction(job ? { kind: canRestore(job, Date.now()) ? 'restore' : 'review', job } : { kind: 'upload' });
    setWizardJob(job && { kind: 'import', id: job.id });
    setWizardPurpose(job ? 'review' : 'upload');
  }, []);
  const chooseAction = (next: Action) => {
    fileGeneration.current += 1;
    formOpenedAt.current = Date.now();
    if (next.kind !== 'reuse') retryArchiveKey.current = null;
    actionOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    actionKeyboard.current = actionOpener.current?.matches(':focus-visible') ?? false;
    credentialsForm.current?.reset();
    clearFeedback();
    setWizardJob(
      'job' in next && ['review', 'restore', 'download'].includes(next.kind)
        ? { kind: next.kind === 'download' ? 'export' : 'import', id: next.job.id }
        : null,
    );
    setWizardPurpose(next.kind);
    if (!embedded) setWizardOpen(true);
    setAction(next);
    removalActive.current = false;
    setRemoval(null);
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abort.current?.abort();
      retryArchiveKey.current = null;
      downloadCleanup.current?.();
    };
  }, []);
  useEffect(() => {
    if (action) {
      const keyboard = actionOpener.current
        ? actionKeyboard.current
        : document.activeElement instanceof HTMLElement && document.activeElement.matches(':focus-visible');
      credentialsForm.current?.querySelector<HTMLElement>(keyboard ? 'input:not([type=hidden]):not([type=file])' : 'h3')?.focus();
    } else if (!removalActive.current && (embedded || !wizardOpen) && actionOpener.current?.isConnected) actionOpener.current.focus();
  }, [action, embedded, wizardOpen]);
  const data = status.data;
  const savedBackups = (data?.exports.jobs ?? []).filter((job) => savedBackupEligible(job)).sort((a, b) => b.createdAt - a.createdAt);
  const selectedSavedBackup = savedBackups.find((job) => job.id === savedBackupId);
  useEffect(() => {
    if (!initialImportId || guidedImportCleared || seededImport.current === initialImportId || action || busy) return;
    const job = data?.imports.jobs.find((entry) => entry.id === initialImportId);
    if (!job || importRunning(job)) return;
    if (job.uploadedBytes <= 0) setGuidedImportCleared(true);
    else seededImport.current = initialImportId;
    showImport(job.uploadedBytes > 0 ? job : null);
  }, [initialImportId, guidedImportCleared, data, action, busy, showImport]);
  const restore = restoreForAttempt(restoreAttempt, data?.restore.job);
  const unlocked =
    action?.kind === 'upload'
      ? restoreSource === 'server'
        ? selectedSavedBackup?.local === true
        : fileUnlocked
      : (action?.kind === 'review' || action?.kind === 'reuse') && action.job.local === true;
  const terminalRestore = Boolean(restore && ['succeeded', 'rolled-back'].includes(restore.status));
  const terminalAuthority = useQuery({
    queryKey: ['orbis-restore-terminal-authority', user.id, terminalRestore ? restore?.id : null],
    queryFn: ({ signal }) => readOperationStatus(signal),
    enabled: visible && terminalRestore,
    retry: false,
    refetchInterval: (query) => (restoreCanResume(restore, query.state.data) ? false : 2000),
    refetchIntervalInBackground: false,
  });
  const restoreSettled = !status.isError && !terminalAuthority.isError && restoreCanResume(restore, terminalAuthority.data);
  const awaitingAcceptedRestore = awaitingRestore.current && !restoreSettled;
  const terminalChecking = terminalRestore && !restoreSettled;
  const guidedImportId = guidedImportCleared ? undefined : initialImportId;
  const visibleImports = guidedImportId ? data?.imports.jobs.filter((job) => job.id === guidedImportId) : data?.imports.jobs;
  const selectedImport = visibleImports?.find((job) => job.id === guidedImportId);
  const activeImport = wizardJob?.kind === 'import' ? data?.imports.jobs.find((job) => job.id === wizardJob.id) : selectedImport;
  const runningImport = activeImport && importRunning(activeImport) ? activeImport : undefined;
  const exportRunning = data?.exports.jobs.some((job) => job.status === 'running');
  const restoreActive = Boolean(restore && !terminalRestore);
  useEffect(() => {
    const reset = data?.exports.resetGeneration;
    if (!reset || observedReset.current === reset.id || restoreActive || busy || runningImport || exportRunning) return;
    observedReset.current = reset.id;
    if (formOpenedAt.current >= reset.createdAt) return;
    abort.current?.abort();
    awaitingRestore.current = false;
    retryArchiveKey.current = null;
    credentialsForm.current?.reset();
    setRestoreAttempt(null);
    setFile(null);
    clearFeedback();
    setWizardJob(null);
    setWizardOpen(false);
    setGuidedImportCleared(true);
    setAction(embedded ? { kind: 'upload' } : null);
  }, [data, restoreActive, busy, runningImport, exportRunning, embedded, clearFeedback]);
  const locked = busy || stoppingPreparation || restoreActive || terminalChecking || awaitingAcceptedRestore;
  const continuity = useRestoreDeparture(restore?.status === 'rolled-back' ? null : restore, status.isError);
  useEffect(() => {
    if (restore && restore.status === 'running') awaitingRestore.current = true;
    if (restoreSettled && awaitingRestore.current) {
      awaitingRestore.current = false;
      setRestoreSettled((value) => value + 1);
    }
  }, [restore, restoreSettled]);
  useEffect(() => {
    onActivityChange?.(locked || Boolean(runningImport));
  }, [locked, runningImport, onActivityChange]);
  useEffect(() => {
    if (!error || busy || awaitingAcceptedRestore || !activeImport || !canRestore(activeImport, Date.now())) return;
    if (action?.kind === 'upload' || action?.kind === 'review') {
      setAction({ kind: 'restore', job: activeImport });
      setWizardPurpose('restore');
    }
  }, [error, busy, awaitingAcceptedRestore, activeImport, action?.kind]);
  useEffect(() => () => onActivityChange?.(false), [onActivityChange]);
  const working = locked || Boolean(exportRunning) || Boolean(data?.imports.jobs.some(importRunning));
  const refresh = () => {
    void status.refetch();
    if (terminalRestore) void terminalAuthority.refetch();
  };
  const run = async (work: (signal: AbortSignal) => Promise<void>, options?: { onError?: (message: string) => void; refresh?: boolean }) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    const controller = new AbortController();
    abort.current = controller;
    try {
      await work(controller.signal);
    } catch (failure) {
      if (mounted.current && !(cancelPreparationRequested.current && controller.signal.aborted))
        (options?.onError ?? setError)(failure instanceof Error ? failure.message : 'The backup action failed. Refresh status before retrying.');
    } finally {
      if (mounted.current) {
        setBusy(false);
        if (options?.refresh !== false) refresh();
      }
      abort.current = null;
      running.current = false;
    }
  };
  const openRemoval = (target: BackupRemovalTarget, opener: HTMLButtonElement) => {
    const triggers = [...(section.current?.querySelectorAll<HTMLButtonElement>('[data-backup-removal-trigger]') ?? [])];
    const index = triggers.indexOf(opener);
    removalAnchor.current = opener;
    removalFallback.current = triggers[index + 1] ?? triggers[index - 1] ?? section.current;
    removalDeleted.current = false;
    removalActive.current = true;
    setRemovalAnchorRect(opener.getBoundingClientRect());
    setRemovalError(null);
    setAction(null);
    setRemoval(target);
  };
  const closeRemoval = () => {
    if (running.current) return;
    removalActive.current = false;
    setRemoval(null);
    setRemovalError(null);
  };
  const confirmRemoval = () => {
    if (!removal || running.current || status.isError || restoreActive) return;
    const selected = removal;
    setRemovalError(null);
    void run(
      async (signal) => {
        await backupRequest(`${selected.kind === 'import' ? '/imports' : ''}/${selected.id}`, 'DELETE', undefined, signal);
        removalDeleted.current = true;
        await status.refetch();
        if (mounted.current) {
          removalActive.current = false;
          setRemoval(null);
          setRemovalError(null);
        }
      },
      { onError: setRemovalError, refresh: false },
    );
  };
  const submitAction = (action: Action, form: Pick<HTMLFormElement, 'querySelector' | 'querySelectorAll'>, values: FormData) => {
    if (running.current) return;
    if (action.kind === 'reuse' && retryArchiveKey.current?.restoreId === action.job.id) values.set('passphrase', retryArchiveKey.current.passphrase);
    let submission: ReturnType<typeof prepareBackupSubmission>;
    try {
      if (action.kind === 'upload' && restoreSource === 'server' && !selectedSavedBackup)
        throw new BackupFormError('file', 'Choose an available server backup.');
      submission = prepareBackupSubmission(form, values, {
        kind: action.kind,
        totpEnabled: Boolean(user?.totpEnabled),
        fileValid: restoreSource === 'server' ? Boolean(selectedSavedBackup) : Boolean(file && file.size >= 52),
        uploadFromServer: action.kind === 'upload' && restoreSource === 'server',
        restoreProofRequired: accountSecurity.data?.requireRestoreAuthentication === true,
        unlocked,
        backupProofRequired: accountSecurity.data?.requireCaptureAuthentication === true,
        restoreValid: action.kind !== 'restore' || (canRestore(action.job, Date.now()) && Boolean(action.job.review)),
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Check the backup password or passphrase.');
      if (reason instanceof BackupFormError) {
        const target =
          reason.field === 'file'
            ? form.querySelector<HTMLElement>(`[id="${id}-${reason.field}"]`)
            : form.querySelector<HTMLElement>(`[name="${reason.field}"]`);
        target?.focus();
      }
      return;
    }
    const { credentials, passphrase } = submission;
    const selected = action;
    const newAttempt = ['download', 'cancel-restore'].includes(selected.kind) ? null : beginRestoreAttempt(data?.restore.job);
    if (newAttempt) setRestoreAttempt(newAttempt);
    const work = run(
      async (signal) => {
        const acceptRestore = async (send: (onSubmit: () => void) => Promise<unknown>) => {
          let accepted: unknown;
          try {
            accepted = await send(() => {
              awaitingRestore.current = true;
            });
          } catch (failure) {
            if (failure instanceof BackupApiError && failure.status >= 400 && failure.status < 500) awaitingRestore.current = false;
            throw failure;
          }
          const acceptedJob = restoreJobSchema.allows(accepted) ? accepted : restoreStatusSchema.allows(accepted) ? accepted.job : null;
          if (!acceptedJob) throw new Error('Restore status could not be confirmed. Refresh status before trying again.');
          if (newAttempt) setRestoreAttempt(acceptRestoreAttempt(newAttempt, acceptedJob));
          retryArchiveKey.current = passphrase ? { restoreId: acceptedJob.id, passphrase } : null;
          try {
            armAcceptedRestore(acceptedJob.id, sessionStorage);
          } catch {
            /* Status polling can still establish a started restore. */
          }
          setNotice('Restore accepted. Keep this page open while Orbis reconnects and checks completion.');
        };
        const reviewUpload = async (importId: string) => {
          const reviewed = await reviewForRestore(importId, passphrase, signal);
          setRestoreAttempt(null);
          setWizardPurpose('restore');
          setAction({ kind: 'restore', job: reviewed });
          setNotice('Backup verified. Review its contents before restoring.');
        };
        if (selected.kind === 'upload') {
          let uploadedJob: ImportJob;
          if (restoreSource === 'server') {
            if (!selectedSavedBackup || !savedBackupEligible(selectedSavedBackup)) throw new Error('Choose an available server backup.');
            uploadedJob = await importSavedBackup(selectedSavedBackup.id, credentials, signal);
            if (uploadedJob.status !== 'uploaded') throw new Error('The saved archive could not be imported. Review its status before retrying.');
            if (mounted.current) setWizardJob({ kind: 'import', id: uploadedJob.id });
          } else {
            if (!file || file.size < 52) throw new Error('Choose a complete encrypted Orbis backup file.');
            if ((await backupFileFamily(file)) === 'settings') {
              setRestoreAttempt(null);
              setSettingsFile(file);
              return;
            }
            const job = await createImport(signal);
            if (mounted.current) setWizardJob({ kind: 'import', id: job.id });
            setUpload({ completed: 0, total: file.size, confirmed: false });
            uploadedJob = await uploadBackup(job.id, file, signal, (completed, total) => {
              if (mounted.current) setUpload({ completed, total, confirmed: false });
            });
            if (mounted.current) setUpload({ completed: file.size, total: file.size, confirmed: true });
          }
          await reviewUpload(uploadedJob.id);
        } else if (selected.kind === 'reuse') {
          const reused = await backupRequest(`/restores/${selected.job.id}/reuse`, 'POST', {}, signal);
          if (!importJobSchema.allows(reused) || reused.status !== 'uploaded')
            throw new Error('The saved restore archive is unavailable. Your recovery files have been preserved.');
          setWizardJob({ kind: 'import', id: reused.id });
          await acceptRestore((sent) => restoreAfterReview(reused.id, passphrase, credentials, signal, undefined, sent));
        } else if (selected.kind === 'review') {
          await reviewUpload(selected.job.id);
        } else if (selected.kind === 'download') {
          startDownload(selected.job.id, credentials);
        } else if (selected.kind === 'restore') {
          await acceptRestore(async (sent) => submitRestore(selected.job, credentials, signal, undefined, sent));
        } else {
          await backupRequest(`/restores/${selected.job.id}/cancel`, 'POST', credentials.password ? credentials : {}, signal);
        }
        if (mounted.current && selected.kind !== 'upload' && selected.kind !== 'review') setAction(null);
      },
      {
        onError: (message) => {
          if (!awaitingRestore.current && newAttempt) setRestoreAttempt(null);
          setError(message);
        },
      },
    );
    if (newAttempt) preparationWork.current = work;
    void work.finally(() => {
      if (preparationWork.current === work) preparationWork.current = null;
    });
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (action) submitAction(action, event.currentTarget, new FormData(event.currentTarget));
  };
  const retrySavedRestore = () => {
    if (!restore || !restoreSettled || working || accountSecurity.isPending || accountSecurity.isError) return;
    const next: Action = { kind: 'reuse', job: restore };
    if (retryArchiveKey.current?.restoreId !== restore.id || accountSecurity.data?.requireRestoreAuthentication) {
      chooseAction(next);
      return;
    }
    const values = new FormData();
    values.set('passphrase', retryArchiveKey.current.passphrase);
    setAction(next);
    setWizardPurpose('reuse');
    if (!embedded) setWizardOpen(true);
    submitAction(next, { querySelectorAll: () => [] as unknown as NodeListOf<HTMLInputElement>, querySelector: () => null }, values);
  };
  const closeWizard = () => {
    if (locked) return;
    fileGeneration.current += 1;
    credentialsForm.current?.reset();
    clearFeedback();
    setAction(null);
    setFile(null);
    setWizardOpen(false);
    onReturn?.();
  };
  const dismissForm = () => {
    if (running.current || locked) return;
    retryArchiveKey.current = null;
    setRestoreAttempt(null);
    if (!embedded) {
      closeWizard();
      return;
    }
    fileGeneration.current += 1;
    credentialsForm.current?.reset();
    clearFeedback();
    if (onDismiss) {
      onActivityChange?.(false);
      onDismiss();
    } else showImport(action?.kind === 'review' || action?.kind === 'restore' ? action.job : null);
  };
  const cancelPreparation = async () => {
    if (cancelPreparationRequested.current || restoreActive || awaitingRestore.current) return;
    cancelPreparationRequested.current = true;
    setStoppingPreparation(true);
    setError(null);
    const importId = wizardJob?.kind === 'import' ? wizardJob.id : action && 'job' in action && action.kind === 'review' ? action.job.id : null;
    abort.current?.abort();
    try {
      await preparationWork.current;
      if (awaitingRestore.current) throw new Error('The restore may have started. Check its status before leaving.');
      const retained = await cancelImportBeforeRestore(importId);
      await status.refetch();
      if (!mounted.current) return;
      setRestoreAttempt(null);
      clearFeedback();
      retryArchiveKey.current = null;
      credentialsForm.current?.reset();
      if (embedded && onDismiss) {
        onActivityChange?.(false);
        onDismiss();
      } else showImport(embedded && retained && retained.uploadedBytes > 0 ? retained : null);
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : 'Backup cancellation could not be confirmed. Check status.');
    } finally {
      cancelPreparationRequested.current = false;
      if (mounted.current) setStoppingPreparation(false);
    }
  };
  const continueAfterRestore = () => {
    if (!restore || !restoreSettled || busy || stoppingPreparation) return;
    retryArchiveKey.current = null;
    const storage = operationContinuityStorage();
    if (storage) clearMatchingRestoreContinuity(restore.id, storage);
    awaitingRestore.current = false;
    setDismissedRestoreId(restore.id);
    setRestoreAttempt(null);
    setAction(null);
    setWizardOpen(false);
    setError(null);
    if (embedded) {
      onActivityChange?.(false);
      if (onDismiss) onDismiss();
      else setAction({ kind: 'upload' });
    }
  };
  const simpleAction = (path: string) =>
    void run(async (signal) => {
      await backupRequest(path, 'POST', undefined, signal);
    });
  const missing = status.error instanceof BackupApiError && status.error.status === 404;
  const reconnectingAcceptedRestore = status.isError && isAcceptedRestoreReconnect(status.error, restore?.status, awaitingRestore.current);
  const unavailable = !data || !data.exports.available || !data.imports.available || status.isError;
  const phraseNeeded =
    !unlocked &&
    (action?.kind === 'review' || action?.kind === 'upload' || (action?.kind === 'reuse' && retryArchiveKey.current?.restoreId !== action.job.id));
  const needsCredentials =
    action !== null &&
    proofNeeded({
      kind: action.kind,
      uploadFromServer: action.kind === 'upload' && restoreSource === 'server',
      restoreProofRequired: accountSecurity.data?.requireRestoreAuthentication,
      backupProofRequired: accountSecurity.data?.requireCaptureAuthentication,
    });
  const destructive = action?.kind === 'restore';
  const startDownload = (jobId: string, credentials: Partial<BackupCredentials>) => {
    downloadCleanup.current?.();
    downloadCleanup.current = downloadBackup(jobId, credentials, (message) => {
      if (mounted.current) setError(message);
    });
    setNotice('Download requested. Your browser shows its progress and confirms when the file has been saved.');
  };
  const requestDownload = (job: ExportJob, opener: HTMLButtonElement) => {
    if (accountSecurity.isPending || accountSecurity.isError) {
      setError('Account security could not be checked. Retry before downloading.');
      return;
    }
    if (!accountSecurity.data.requireCaptureAuthentication) {
      startDownload(job.id, {});
      return;
    }
    const keyboard = opener.matches(':focus-visible');
    chooseAction({ kind: 'download', job });
    actionOpener.current = opener;
    actionKeyboard.current = keyboard;
  };
  const renderExportJob = (job: ExportJob, inWizard = false) => (
    <article className="system-backups-job" data-ready={job.status === 'succeeded' || undefined} key={job.id}>
      <h4>{exportName(job)}</h4>
      <p role={job.status === 'failed' ? 'alert' : undefined}>
        {job.status === 'failed' ? 'Backup failed. ' : job.status === 'cancelled' ? 'Backup cancelled. ' : ''}
        {job.message}
      </p>
      {job.status === 'running' ? (
        <RecoveryProgress label={`Backup · ${stageLabels[job.stage] ?? 'Checking progress'}`} completed={job.completedBytes} total={job.totalBytes} />
      ) : null}
      <BackupDownloadReady job={job} disabled={busy || status.isError || !data} onDownload={(opener) => requestDownload(job, opener)} />
      <div className="system-backups-actions">
        {job.status === 'running' ? (
          <Button variant="outline" disabled={busy || status.isError} onClick={() => simpleAction(`/${job.id}/cancel`)}>
            Cancel backup
          </Button>
        ) : null}
        {!inWizard && job.status !== 'running' ? (
          <BackupRemoveTrigger
            disabled={busy || status.isError}
            onClick={(event) => openRemoval({ kind: 'export', id: job.id }, event.currentTarget)}
          />
        ) : null}
      </div>
    </article>
  );
  const renderImportJob = (job: ImportJob, inWizard = false) => (
    <article className="system-backups-job" key={job.id}>
      <h4>{new Date(job.createdAt).toLocaleString()}</h4>
      <p>{job.message}</p>
      {importRunning(job) ? (
        <RecoveryProgress
          label={`Verification · ${stageLabels[job.stage] ?? 'Checking progress'}`}
          completed={job.completedBytes}
          total={job.totalBytes}
        />
      ) : null}
      {job.review ? <Review review={job.review} /> : null}
      {job.reviewExpiresAt ? <p>Review expires {new Date(job.reviewExpiresAt).toLocaleTimeString()}. Verify again if it expires.</p> : null}
      <div className="system-backups-actions">
        {job.uploadedBytes > 0 && !importRunning(job) ? (
          <Button
            intent="danger"
            disabled={working || status.isError}
            onClick={() => chooseAction({ kind: canRestore(job, Date.now()) ? 'restore' : 'review', job })}
          >
            Restore
          </Button>
        ) : null}
        {['uploading', 'reviewing'].includes(job.status) ? (
          <Button variant="outline" disabled={busy || status.isError} onClick={() => simpleAction(`/imports/${job.id}/cancel`)}>
            Cancel
          </Button>
        ) : null}
        {inWizard || importRunning(job) ? null : (
          <BackupRemoveTrigger
            disabled={busy || restoreActive || status.isError}
            onClick={(event) => openRemoval({ kind: 'import', id: job.id }, event.currentTarget)}
          />
        )}
      </div>
    </article>
  );
  const sceneRestore = restore ? restorePresentation(restore, status.isError) : undefined;
  const restorePanel =
    restore && dismissedRestoreId !== restore.id ? (
      <article className="system-backups-job" aria-labelledby={`${id}-restore`}>
        <h3 id={`${id}-restore`}>Server restore</h3>
        <output>{restore.message}</output>
        {restore.status === 'running' ? (
          <RecoveryProgress
            label={sceneRestore?.status ?? 'Restoring this server'}
            completed={restore.percent ?? 0}
            total={restore.percent === null ? null : 100}
            unit="percent"
          />
        ) : null}
        {restore.status === 'succeeded' ? <RecoveryProgress label="Restore complete" completed={0} total={null} settled /> : null}
        {restore.status === 'running' ? (
          <p>Orbis may disconnect while replacing its configuration and app data. Status is checked automatically when the connection returns.</p>
        ) : null}
        <div className="system-backups-actions">
          {restore.canCancel ? (
            <Button variant="outline" disabled={busy || status.isError} onClick={() => chooseAction({ kind: 'cancel-restore', job: restore })}>
              Cancel
            </Button>
          ) : null}
          {terminalRestore && restoreSettled ? (
            <Button
              intent="danger"
              disabled={working || unavailable || accountSecurity.isPending || accountSecurity.isError}
              onClick={retrySavedRestore}
            >
              Restore saved backup
            </Button>
          ) : null}
          {terminalRestore ? (
            <Button variant="outline" onClick={restoreSettled ? continueAfterRestore : refresh} disabled={busy || terminalAuthority.isFetching}>
              {restoreSettled ? 'Continue' : 'Check status'}
            </Button>
          ) : null}
        </div>
      </article>
    ) : null;
  const credentialPanel = (
    <>
      {action && (recoveryScene || !(action.kind === 'upload' && ((busy && upload) || restoreActive || awaitingRestore.current))) ? (
        <form className="system-backups-form" ref={credentialsForm} onSubmit={submit} aria-labelledby={`${id}-action`} noValidate>
          <h3 id={`${id}-action`} className={embedded ? undefined : 'visually-hidden'} tabIndex={-1}>
            {action.kind === 'upload' ? 'Choose your backup' : actionLabels[action.kind]}
          </h3>
          {action.kind === 'upload' ? (
            <>
              <SelectionGroup role="group" aria-label="Backup location">
                <Button
                  type="button"
                  variant="outline"
                  aria-pressed={restoreSource === 'upload'}
                  disabled={busy}
                  onClick={() => setRestoreSource('upload')}
                >
                  Upload a file
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  aria-pressed={restoreSource === 'server'}
                  disabled={busy || !savedBackups.length}
                  onClick={() => setRestoreSource('server')}
                >
                  Saved on server
                </Button>
              </SelectionGroup>
              {restoreSource === 'server' ? (
                <Select value={savedBackupId} disabled={busy} onValueChange={setSavedBackupId}>
                  <SelectTrigger id={`${id}-file`} label="Server backup">
                    <SelectValue placeholder="Choose a backup" />
                  </SelectTrigger>
                  <SelectContent>
                    {savedBackups.map((job) => (
                      <SelectItem key={job.id} value={job.id}>
                        {exportName(job)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <>
                  <input
                    ref={filePicker}
                    type="file"
                    aria-label="Encrypted Orbis backup"
                    className="visually-hidden"
                    tabIndex={-1}
                    accept=".orbis,.orbis-settings,application/octet-stream"
                    disabled={working || unavailable}
                    onChange={(event) => {
                      const chosen = event.currentTarget.files?.[0] ?? null;
                      const generation = ++fileGeneration.current;
                      setFile(chosen);
                      setFileUnlocked(false);
                      setError(null);
                      if (chosen)
                        void backupFileFamily(chosen)
                          .then((family) => {
                            if (generation !== fileGeneration.current) return;
                            setFileUnlocked(family === 'unlocked');
                            if (family === 'settings') setSettingsFile(chosen);
                          })
                          .catch((failure: unknown) => {
                            if (generation === fileGeneration.current)
                              setError(failure instanceof Error ? failure.message : 'This file is not a supported backup.');
                          });
                      setUpload(null);
                      event.currentTarget.value = '';
                    }}
                  />
                  <div className="system-backups-file-picker">
                    <Button
                      id={`${id}-file`}
                      type="button"
                      variant="outline"
                      disabled={working || unavailable}
                      aria-describedby={`${id}-filename`}
                      onClick={() => filePicker.current?.click()}
                    >
                      Choose file
                    </Button>
                    <span id={`${id}-filename`} className="system-backups-file" aria-live="polite">
                      {file ? (
                        <>
                          {file.name}
                          <small>{formatBackupBytes(file.size)}</small>
                        </>
                      ) : (
                        'No file chosen'
                      )}
                    </span>
                  </div>
                </>
              )}
            </>
          ) : null}
          {destructive || action.kind === 'upload' || action.kind === 'review' || action.kind === 'reuse' ? (
            <>
              {destructive && action.job.review ? <Review review={action.job.review} /> : null}
              <p className="system-backups-warning">
                This replaces the server’s configuration, accounts and managed app data. Apps will stop and Orbis will restart. Keep a current backup
                before continuing.
              </p>
            </>
          ) : null}
          {needsCredentials ? (
            <div className="system-backups-fields">
              <BackupAccountFields id={id} label="Current account password" disabled={busy} />
            </div>
          ) : null}
          {phraseNeeded ? (
            <Input
              name="passphrase"
              id={`${id}-passphrase`}
              label={needsCredentials ? 'Backup password (if different)' : 'Backup password'}
              type="password"
              autoComplete="off"
              maxLength={1024}
              required={!needsCredentials}
              disabled={busy}
            />
          ) : null}
          {accountSecurity.isError ? (
            <InlineFeedback>
              Account security could not be checked.{' '}
              <Button type="button" variant="outline" onClick={() => void accountSecurity.refetch()}>
                Retry
              </Button>
            </InlineFeedback>
          ) : null}
          <div className="system-backups-actions">
            {embedded && action.kind === 'upload' && !onDismiss ? null : (
              <Button
                type="button"
                variant="outline"
                disabled={busy || stoppingPreparation}
                onClick={() => {
                  if (
                    wizardJob?.kind === 'import' &&
                    data?.imports.jobs.some((job) => job.id === wizardJob.id && ['uploading', 'reviewing'].includes(job.status))
                  )
                    void cancelPreparation();
                  else dismissForm();
                }}
              >
                {action.kind === 'cancel-restore' ? 'Back' : 'Cancel'}
              </Button>
            )}
            <Button
              type="submit"
              intent={destructive ? 'danger' : 'primary'}
              disabled={
                busy ||
                unavailable ||
                accountSecurity.isPending ||
                accountSecurity.isError ||
                (['upload', 'review', 'restore', 'reuse'].includes(action.kind) && working) ||
                (action.kind === 'upload' && restoreSource === 'upload' && !file) ||
                (destructive && !canRestore(action.job, Date.now()))
              }
            >
              {busy ? 'Working…' : submitLabels[action.kind]}
            </Button>
          </div>
        </form>
      ) : null}
      {upload ? (
        <div className="system-backups-upload-progress">
          <RecoveryProgress
            label={upload.confirmed ? 'Upload complete' : 'Uploading encrypted backup'}
            completed={upload.completed}
            total={upload.total}
            settled={upload.confirmed}
          />
          {busy && !upload.confirmed && !recoveryScene ? (
            <div className="system-backups-actions">
              <Button type="button" variant="outline" onClick={() => void cancelPreparation()} disabled={stoppingPreparation}>
                Cancel
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? <InlineFeedback>{error}</InlineFeedback> : null}
      {notice ? <output aria-live="polite">{notice}</output> : null}
    </>
  );
  const showRestoreScene = Boolean(restoreActive || awaitingAcceptedRestore || continuity.departing || (busy && action?.kind === 'restore'));
  const showImportScene =
    recoveryScene &&
    !showRestoreScene &&
    (stoppingPreparation || (!error && Boolean((busy && action && ['upload', 'review', 'reuse'].includes(action.kind)) || runningImport)));
  const sceneStatus = showRestoreScene
    ? status.error instanceof BackupApiError && status.error.status === 401
      ? 'Sign in to check restore status'
      : (sceneRestore?.status ?? 'Starting restore')
    : stoppingPreparation
      ? 'Stopping backup preparation'
      : upload && busy && !upload.confirmed
        ? 'Uploading encrypted backup'
        : runningImport
          ? (stageLabels[runningImport.stage] ?? 'Checking backup')
          : 'Checking backup';
  const sceneCompleted = upload && busy && !upload.confirmed ? upload.completed : runningImport?.completedBytes;
  const sceneTotal = upload && busy && !upload.confirmed ? upload.total : runningImport?.totalBytes;
  const sceneDetail = showRestoreScene
    ? sceneRestore?.detail
    : sceneCompleted !== undefined && sceneTotal != null
      ? `${formatBackupBytes(sceneCompleted)} of ${formatBackupBytes(sceneTotal)}`
      : undefined;
  const wizardExport = wizardJob?.kind === 'export' ? data?.exports.jobs.find((job) => job.id === wizardJob.id) : undefined;
  const wizardImport = wizardJob?.kind === 'import' ? data?.imports.jobs.find((job) => job.id === wizardJob.id) : undefined;
  const restoringInWizard = restoreActive || awaitingRestore.current || wizardPurpose === 'restore' || wizardPurpose === 'cancel-restore';
  const refreshButton = (
    <Button variant="outline" type="button" onClick={refresh} disabled={status.isFetching || busy}>
      Refresh
    </Button>
  );
  if (settingsFile)
    return (
      <SettingsBundleSettings
        restoreOnly
        initialFile={settingsFile}
        onReturn={() => {
          setSettingsFile(null);
          setFile(null);
          requestAnimationFrame(() => document.getElementById(`${id}-file`)?.focus());
        }}
      />
    );
  return (
    <section
      ref={section}
      tabIndex={-1}
      className="system-backups-settings"
      data-embedded={embedded}
      data-reduced={Boolean(reduced)}
      aria-labelledby={`${id}-title`}
    >
      <RecoveryScene
        open={showRestoreScene || showImportScene}
        {...(showRestoreScene && { variant: 'restore' as const })}
        title={showRestoreScene ? (sceneRestore?.title ?? 'Restoring') : 'Preparing backup'}
        status={sceneStatus}
        detail={sceneDetail}
        progress={
          showRestoreScene ? sceneRestore?.progress : sceneCompleted !== undefined ? measuredPercent(sceneCompleted, sceneTotal ?? null) : undefined
        }
        active={showRestoreScene ? !status.isError && (sceneRestore?.active ?? true) : showImportScene}
        departing={continuity.departing}
        actions={
          <>
            {showRestoreScene && !busy && restoreAttempt && !restoreAttempt.acceptedId ? (
              <Button onClick={() => window.location.reload()}>Check status</Button>
            ) : null}
            {showRestoreScene && status.isError ? <Button onClick={refresh}>Reconnect</Button> : null}
            {showRestoreScene && status.error instanceof BackupApiError && status.error.status === 401 ? (
              <a className="btn" href="/login">
                Sign in
              </a>
            ) : null}
            {showRestoreScene && !status.isError && !continuity.departing && ['succeeded', 'rolled-back'].includes(restore?.status ?? '') ? (
              <Button onClick={() => window.location.assign('/')}>Open server</Button>
            ) : null}
            {showRestoreScene && restore?.canCancel && !status.isError ? (
              <Button disabled={busy} onClick={() => chooseAction({ kind: 'cancel-restore', job: restore })}>
                Cancel
              </Button>
            ) : null}
            {showImportScene && !awaitingRestore.current ? (
              <Button disabled={stoppingPreparation || status.isError} onClick={() => void cancelPreparation()}>
                {stoppingPreparation ? 'Stopping…' : 'Cancel'}
              </Button>
            ) : null}
          </>
        }
      />
      {downloadsOnly ? <h2>Saved full backups</h2> : null}
      {downloadsOnly && status.isError ? (
        <p role="alert">
          Full backup status could not be loaded.{' '}
          <Button type="button" onClick={refresh}>
            Refresh
          </Button>
        </p>
      ) : null}
      {downloadsOnly ? null : (
        <>
          <div className="system-backups-overview">
            {guidedImportId && !status.isError ? (
              <h3 id={`${id}-title`} className="visually-hidden">
                Encrypted backup
              </h3>
            ) : (
              <div className="system-backups-heading">
                {embedded ? (
                  <h3 id={`${id}-title`} className={guidedImportId ? 'visually-hidden' : undefined}>
                    Encrypted backup
                  </h3>
                ) : (
                  <h2 id={`${id}-title`}>Restore a backup</h2>
                )}
                {hasSettingsHeaderActions && !embedded ? <SettingsHeaderAction>{refreshButton}</SettingsHeaderAction> : refreshButton}
              </div>
            )}
            {embedded ? null : <p>Verify the encrypted archive before replacing this server’s configuration and managed app data.</p>}
            {status.isPending ? <output>Reading backup capabilities…</output> : null}
          </div>
          {status.isError ? (
            <InlineFeedback>
              {reconnectingAcceptedRestore
                ? 'Orbis is reconnecting after the accepted restore. The status below shows the last confirmed progress; the new server has not replied yet.'
                : missing
                  ? 'This server does not provide the full backup and restore API. Update Orbis, then refresh status.'
                  : status.error.message}
              {restoreActive && !reconnectingAcceptedRestore ? ' Reconnecting; the last confirmed restore status remains below.' : ''}
              {status.error instanceof BackupApiError && status.error.status === 401 ? (
                <Button type="button" variant="outline" onClick={() => window.location.reload()}>
                  Sign in again
                </Button>
              ) : null}
            </InlineFeedback>
          ) : null}
          {data && (!data.exports.available || !data.imports.available) ? (
            <InlineFeedback>Backup storage needs operator review. Existing status remains available; new operations are disabled.</InlineFeedback>
          ) : null}
          {embedded || !wizardOpen ? restorePanel : null}
          {action || guidedImportId ? null : (
            <div className="system-backups-actions">
              <Button type="button" variant="outline" disabled={working || unavailable} onClick={() => chooseAction({ kind: 'upload' })}>
                Restore
              </Button>
            </div>
          )}
          {exportRunning ? <InlineFeedback>Finish the existing full backup in Settings before starting a restore.</InlineFeedback> : null}
          {embedded ? credentialPanel : null}
        </>
      )}
      {!downloadsOnly && guidedImportId && data && !selectedImport && !busy && !restoreActive && !awaitingAcceptedRestore ? (
        <InlineFeedback>
          This received backup is no longer available. Choose another backup to continue.
          <Button
            type="button"
            variant="outline"
            disabled={terminalChecking}
            onClick={() => {
              setGuidedImportCleared(true);
              showImport(null);
              setError(null);
            }}
          >
            Choose another backup
          </Button>
        </InlineFeedback>
      ) : null}
      {downloadsOnly && data?.exports.jobs.length ? (
        <div className="system-backups-jobs">
          <h3>Server backups</h3>
          {[...data.exports.jobs].sort((a, b) => b.createdAt - a.createdAt).map((job) => renderExportJob(job))}
        </div>
      ) : null}
      {!downloadsOnly && (!guidedImportId || !action || (selectedImport && importRunning(selectedImport))) && visibleImports?.length ? (
        <div className="system-backups-jobs">
          <h3>{guidedImportId ? 'Backup details' : 'Uploaded backups'}</h3>
          {[...visibleImports].sort((a, b) => b.createdAt - a.createdAt).map((job) => renderImportJob(job))}
        </div>
      ) : null}
      {embedded ? null : (
        <Dialog
          open={wizardOpen}
          onOpenChange={(open) => {
            if (!open) closeWizard();
          }}
        >
          <PressedDialogContent
            hideClose={
              Boolean(action && action.kind !== 'cancel-restore') ||
              Boolean(restoringInWizard && restore?.canCancel) ||
              Boolean(wizardImport && ['uploading', 'reviewing'].includes(wizardImport.status))
            }
            size="md"
            className="system-backups-window"
            closeDisabled={locked}
            aria-describedby={undefined}
            onEscapeKeyDown={(event) => {
              if (locked) event.preventDefault();
            }}
            onInteractOutside={(event) => event.preventDefault()}
            onOpenAutoFocus={(event) => {
              if (actionKeyboard.current) {
                const field = credentialsForm.current?.querySelector<HTMLInputElement>('input:not([type=hidden]):not([type=file])');
                if (field) {
                  event.preventDefault();
                  field.focus();
                }
              }
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {wizardPurpose === 'upload' ? 'Restore a backup' : wizardPurpose ? actionLabels[wizardPurpose] : 'Backup & recovery'}
              </DialogTitle>
            </DialogHeader>
            <Grow step="backup">
              <div className="modal-body system-backups-window-body" data-reduced={Boolean(reduced)}>
                {status.isError ? (
                  <InlineFeedback>
                    {reconnectingAcceptedRestore
                      ? 'Orbis is reconnecting after the accepted restore. Waiting for confirmed status.'
                      : status.error.message}
                  </InlineFeedback>
                ) : null}
                {credentialPanel}
                {action ? null : restoringInWizard ? (
                  restorePanel
                ) : wizardExport ? (
                  renderExportJob(wizardExport, true)
                ) : wizardImport ? (
                  renderImportJob(wizardImport, true)
                ) : wizardJob ? (
                  <RecoveryProgress label="Reading backup status" />
                ) : null}
              </div>
            </Grow>
          </PressedDialogContent>
        </Dialog>
      )}
      <BackupRemovalConfirmation
        target={removal}
        anchor={removalAnchor}
        anchorRect={removalAnchorRect}
        fallback={removalFallback}
        deleted={removalDeleted}
        busy={busy}
        disabled={status.isError || restoreActive}
        error={removalError}
        onCancel={closeRemoval}
        onRemove={confirmRemoval}
      />
    </section>
  );
}
