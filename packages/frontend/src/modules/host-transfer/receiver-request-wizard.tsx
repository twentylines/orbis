import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { NearbyServers } from '@/components/nearby-servers/nearby-servers';
import { RecoveryProgress } from '@/components/recovery-progress/recovery-progress';
import { RecoveryScene } from '@/components/recovery-progress/recovery-scene';
import { measuredPercent } from '@/components/recovery-progress/restore-presentation';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { useAppContext } from '@/context/app-context';
import { OrbisMotionConfig } from '@/desktop/motion-config';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { BackupAccountFields } from '../system-backups/backup-account-fields';
import { formatBackupBytes } from '../system-backups/format-backup';
import { SystemBackupsSettings } from '../system-backups/system-backups-settings';
import {
  cancelRestoreRequest,
  createRestoreRequest,
  type OutgoingRestoreRequest,
  RestoreRequestScope,
  restoreRequestStopped,
  sourceOrigin,
} from './receiver-request-api';
import { restoreExportStage } from './restore-export-stage';
import { useRestoreRequests } from './receiver-request-context';
import { TransferDigits } from './transfer-digits';
import './receiver-request-panel.css';

export function receiverRequestHoldsWindow(job: OutgoingRestoreRequest | null, busy: boolean, available: boolean) {
  return available && (busy || Boolean(job && !restoreRequestStopped.has(job.status)));
}

type Props = { embedded?: boolean; recoveryScene?: boolean; onActivityChange?: (active: boolean) => void; onDismiss?: () => void };

export function ReceiverRequestWizard({ onActivityChange, onDismiss, recoveryScene = false }: Props) {
  const { user } = useAppContext();
  const requests = useRestoreRequests();
  const id = useId();
  const reduced = useReducedMotion();
  const [address, setAddress] = useState('');
  const [followed, setFollowed] = useState<OutgoingRestoreRequest | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const abort = useRef<AbortController | null>(null);
  const scope = useRef(new RestoreRequestScope());
  const activity = useRef(onActivityChange);
  activity.current = onActivityChange;
  const available = requests?.available === true;
  const outgoing = requests?.snapshot.outgoing ?? [];
  const running = outgoing.find((value) => !restoreRequestStopped.has(value.status) && value.expiresAt > Date.now());
  const job = outgoing.find((value) => value.id === followed?.id) ?? followed ?? running ?? null;
  const received = outgoing.filter((value) => value.status === 'complete' && value.expiresAt > Date.now());
  const arrived = job?.status === 'complete' ? job.importId : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: Another account must not see the earlier work or password.
  useLayoutEffect(() => {
    const forget = () => {
      scope.current.invalidate();
      abort.current?.abort();
      form.current?.reset();
    };
    forget();
    setBusy(false);
    setError(null);
    setFollowed(null);
    setReviewing(null);
    setAddress('');
    return () => {
      forget();
      activity.current?.(false);
    };
  }, [requests?.authority]);
  useLayoutEffect(() => {
    if (arrived) setReviewing(arrived);
  }, [arrived]);
  useLayoutEffect(() => {
    if (!reviewing) activity.current?.(receiverRequestHoldsWindow(job, busy, available));
  }, [busy, job, available, reviewing]);

  const run = (action: (signal: AbortSignal) => Promise<OutgoingRestoreRequest>, then: (value: OutgoingRestoreRequest) => void) => {
    if (busy || !requests?.available) return;
    const generation = scope.current.begin();
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    setError(null);
    void action(controller.signal)
      .then((value) => {
        if (!scope.current.current(generation)) return;
        requests.remember(value);
        then(value);
      })
      .catch((reason: unknown) => {
        if (scope.current.current(generation)) setError(reason instanceof Error ? reason.message : 'The other server did not answer. Try again.');
      })
      .finally(() => {
        if (!scope.current.current(generation)) return;
        setBusy(false);
        abort.current = null;
      });
  };
  const connect = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const password = String(values.get('password') ?? '');
    const totpCode = String(values.get('totpCode') ?? '');
    let origin: string;
    try {
      origin = sourceOrigin(address);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : null);
      return;
    }
    if (!password || (user?.totpEnabled && !/^\d{6}$/.test(totpCode))) {
      setError(user?.totpEnabled ? 'Type your password and authentication code.' : 'Type your password.');
      return;
    }
    run((signal) => createRestoreRequest(origin, { password, ...(totpCode ? { totpCode } : {}) }, signal), setFollowed);
  };
  const stop = () => {
    if (!available) {
      scope.current.invalidate();
      abort.current?.abort();
      activity.current?.(false);
      onDismiss?.();
    } else if (job && !restoreRequestStopped.has(job.status)) run((signal) => cancelRestoreRequest(job.id, signal), setFollowed);
    else onDismiss?.();
  };

  if (user?.operator !== true) return null;
  if (reviewing)
    return (
      <SystemBackupsSettings
        embedded
        recoveryScene={recoveryScene}
        initialImportId={reviewing}
        onActivityChange={onActivityChange}
        onDismiss={onDismiss}
      />
    );
  if (!requests || !available)
    return (
      <div className="receiver-request-card">
        <InlineFeedback>{requests?.error ?? 'This server does not answer. Sign in again and come back here.'}</InlineFeedback>
        <div className="receiver-request-actions">
          <Button type="button" onClick={stop}>
            Close
          </Button>
        </div>
      </div>
    );

  const step = job ? (restoreRequestStopped.has(job.status) ? 'stopped' : job.status === 'awaiting-source-approval' ? 'compare' : 'copy') : 'choose';
  const progress = job?.status === 'source-exporting' ? job.exportProgress : job?.status === 'receiving' ? job : undefined;
  const copying = job?.status === 'source-exporting' ? restoreExportStage(job.exportProgress?.stage) : 'Copying to this server';
  return (
    <OrbisMotionConfig>
      <div className="receiver-request-card">
        <RecoveryScene
          open={recoveryScene && step === 'copy'}
          title="Moving your server"
          status={copying}
          detail={
            progress?.totalBytes != null ? `${formatBackupBytes(progress.completedBytes)} of ${formatBackupBytes(progress.totalBytes)}` : undefined
          }
          progress={progress ? measuredPercent(progress.completedBytes, progress.totalBytes) : undefined}
          active={step === 'copy'}
          actions={
            <Button onClick={stop} disabled={busy}>
              Cancel
            </Button>
          }
        />
        <AnimatePresence initial={false} mode="wait">
          <motion.div
            key={step}
            initial={{ opacity: 0, x: reduced ? 0 : 16 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: reduced ? 0 : -16 }}
            transition={{ duration: reduced ? 0 : 0.2 }}
          >
            {step === 'choose' ? (
              <form ref={form} className="receiver-request-form" onSubmit={connect} noValidate>
                <NearbyServers
                  onSelect={(origin) => {
                    setAddress(origin);
                    setError(null);
                  }}
                />
                <Input
                  name="sourceOrigin"
                  id={`${id}-address`}
                  label="Address of the old server"
                  placeholder="192.168.1.30"
                  inputMode="url"
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  value={address}
                  onChange={(event) => {
                    setAddress(event.currentTarget.value);
                    setError(null);
                  }}
                  maxLength={2048}
                  disabled={busy}
                />
                <BackupAccountFields id={id} label="Your password on this server" disabled={busy} />
                {received.length ? (
                  <ul className="receiver-request-list">
                    {received.map((value) => (
                      <li key={value.id}>
                        <span>Already copied from {new URL(value.sourceOrigin).host}</span>
                        <Button type="button" onClick={() => setReviewing(value.importId)}>
                          Continue
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {error ? <InlineFeedback>{error}</InlineFeedback> : null}
                <div className="receiver-request-actions">
                  {recoveryScene ? null : (
                    <Button type="button" disabled={busy} onClick={stop}>
                      Cancel
                    </Button>
                  )}
                  <Button type="submit" intent="primary" loading={busy}>
                    Connect
                  </Button>
                </div>
              </form>
            ) : (
              <div className="receiver-request-form">
                {step === 'compare' && job ? (
                  <>
                    <p>Open Orbis on {new URL(job.sourceOrigin).host}. It must show this number. Approve it there.</p>
                    <TransferDigits value={job.digits} />
                    <RecoveryProgress label="Waiting for the old server" />
                  </>
                ) : null}
                {step === 'copy' ? <RecoveryProgress label={copying} completed={progress?.completedBytes} total={progress?.totalBytes} /> : null}
                {step === 'stopped' && job && job.status !== 'complete' ? <InlineFeedback>{job.message}</InlineFeedback> : null}
                {error ? <InlineFeedback>{error}</InlineFeedback> : null}
                <div className="receiver-request-actions">
                  {step === 'stopped' ? (
                    <Button
                      type="button"
                      intent="primary"
                      onClick={() => {
                        setFollowed(null);
                        setError(null);
                      }}
                    >
                      Try again
                    </Button>
                  ) : (
                    <Button type="button" disabled={busy} onClick={stop}>
                      Cancel
                    </Button>
                  )}
                </div>
              </div>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </OrbisMotionConfig>
  );
}
