import { useEffect, useId, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { compare, valid } from '@/lib/semver-lite';
import { Button } from '@/components/ui/Button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogSection,
  DialogFeedback,
} from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { mayLeavePages } from '@/desktop/open-pages';
import { rememberAcceptedCoreUpdate } from '@/desktop/host-update-watch';
import { duringCoreUpdateRequest } from '@/desktop/core-update-request';
import { validCoreUpdate } from '@/desktop/core-update-state';
import { orbisUpdateNoticeOptions } from '@/desktop/orbis-release';
import { formatOrbisVersion } from '@/desktop/orbis-version';
import {
  applyStableChannelInstall,
  enrollOrbisReleaseChannel,
  orbisReleaseChannelsOptions,
  planStableChannelInstall,
  releaseChannelErrorMessage,
  refreshReleaseChannelRelatedQueries,
  ReleaseChannelRequestError,
  type StableChannelPlan,
} from '@/desktop/release-channels';
import './release-channel-settings.css';

type DialogMode = 'nightly' | 'stable' | null;

function isStablePlan(value: StableChannelPlan): boolean {
  const currentVersion = typeof value.currentTag === 'string' ? valid(value.currentTag) : null;
  const targetVersion = typeof value.targetTag === 'string' ? valid(value.targetTag) : null;
  return (
    typeof value.planId === 'string' &&
    value.planId.length > 0 &&
    typeof value.currentTag === 'string' &&
    typeof value.targetTag === 'string' &&
    currentVersion !== null &&
    targetVersion !== null &&
    compare(targetVersion, currentVersion) < 0 === (value.operation === 'downgrade') &&
    typeof value.targetDigest === 'string' &&
    value.targetDigest.length > 0 &&
    Number.isSafeInteger(value.snapshotBytes) &&
    value.snapshotBytes >= 0 &&
    typeof value.appsMustBeStopped === 'boolean' &&
    (value.backupPolicy === undefined ||
      value.backupPolicy === 'automatic' ||
      (value.backupPolicy === 'none' && value.snapshotBytes === 0 && value.appsMustBeStopped === false)) &&
    typeof value.compatibility === 'string' &&
    Number.isFinite(value.expiresAt) &&
    typeof value.forced === 'boolean' &&
    Array.isArray(value.warnings) &&
    value.warnings.every((warning) => typeof warning === 'string') &&
    value.returnToStable === true &&
    (value.operation === 'update' || value.operation === 'downgrade')
  );
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && safeLocalErrors.has(error.message)) return error.message;
  return releaseChannelErrorMessage(error, fallback);
}

const safeLocalErrors = new Set([
  'Stable compatibility details could not be verified. Refresh release channels and try again.',
  'The stable installation was not accepted by the host.',
]);

export function ReleaseChannelSettings() {
  const id = useId();
  const reducedMotion = useReducedMotion();
  const selectionMotion = reducedMotion ? { duration: 0 } : { type: 'spring' as const, stiffness: 460, damping: 28, mass: 0.7 };
  const mounted = useRef(false);
  const visible = useWindowVisible();
  const { user } = useAppContext();
  const queryClient = useQueryClient();
  const status = useQuery({ ...orbisReleaseChannelsOptions(), enabled: visible });
  const stable = useQuery(orbisUpdateNoticeOptions(visible, 'stable'));
  const [dialog, setDialog] = useState<DialogMode>(null);
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<StableChannelPlan | null>(null);
  const [planError, setPlanError] = useState('');
  const [canForce, setCanForce] = useState(false);
  const [error, setError] = useState('');
  const [accepted, setAccepted] = useState(false);
  const operator = user?.operator === true;
  const current = status.isError ? undefined : status.data?.current;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const clearReview = () => {
    setPlan(null);
    setPlanError('');
    setCanForce(false);
    setError('');
    setAccepted(false);
  };

  const closeDialog = (open: boolean) => {
    if (open || busy) return;
    setDialog(null);
    clearReview();
  };

  const beginStableReview = async (force = false) => {
    setBusy(true);
    setPlanError('');
    setCanForce(false);
    try {
      const result = await planStableChannelInstall(force);
      if (!isStablePlan(result) || result.forced !== force || result.expiresAt <= Date.now()) {
        throw new Error('Stable compatibility details could not be verified. Refresh release channels and try again.');
      }
      if (!mounted.current) return;
      setPlan(result);
      setAccepted(false);
    } catch (cause) {
      if (!mounted.current) return;
      setCanForce(cause instanceof ReleaseChannelRequestError && cause.canForce && !force);
      setPlanError(errorText(cause, 'Stable installation compatibility could not be checked.'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const chooseChannel = async (channel: 'stable' | 'nightly') => {
    if (!operator || !status.data || busy) return;
    if (channel === current && !(channel === 'stable' && status.data.requiresStableInstall)) return;
    clearReview();
    if (channel === 'nightly') setDialog('nightly');
    else if (status.data.requiresStableInstall) {
      setDialog('stable');
      await beginStableReview();
    } else await enroll('stable');
  };

  const enroll = async (channel: 'stable' | 'nightly') => {
    if (!status.data || !operator || busy) return;
    setBusy(true);
    setError('');
    try {
      const updated = await enrollOrbisReleaseChannel(channel, status.data.revision, channel === 'nightly');
      queryClient.setQueryData(orbisReleaseChannelsOptions().queryKey, updated);
      await refreshReleaseChannelRelatedQueries(queryClient);
      if (mounted.current) setDialog(null);
    } catch (cause) {
      if (mounted.current) setError(errorText(cause, `${channel === 'stable' ? 'Stable' : 'Preview'} channel could not be selected.`));
      void queryClient.invalidateQueries({ queryKey: orbisReleaseChannelsOptions().queryKey });
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const applyStable = async () => {
    if (!plan || !accepted || !operator || busy) return;
    if (plan.expiresAt <= Date.now()) {
      setPlan(null);
      setAccepted(false);
      setPlanError('These compatibility details expired. Check again before continuing.');
      return;
    }
    setBusy(true);
    setError('');
    const currentPlan = plan;
    try {
      if (!(await mayLeavePages())) return;
      await duringCoreUpdateRequest(
        async (submitted) => {
          submitted(currentPlan.planId);
          const result = await applyStableChannelInstall(currentPlan.planId, currentPlan.forced);
          if (
            !result ||
            typeof result.jobId !== 'string' ||
            !validCoreUpdate(result.jobId, currentPlan.targetTag) ||
            !['queued', 'running'].includes(result.state)
          ) {
            throw new Error('The stable installation was not accepted by the host.');
          }
          rememberAcceptedCoreUpdate(result.jobId, currentPlan.targetTag, currentPlan.operation);
        },
        { targetTag: currentPlan.targetTag, operation: currentPlan.operation },
      );
      if (!mounted.current) return;
      setPlan(null);
      setDialog(null);
      setAccepted(false);
      await refreshReleaseChannelRelatedQueries(queryClient);
    } catch (cause) {
      if (mounted.current) setError(errorText(cause, 'The Stable installation could not be started.'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const noStable = Boolean(stable.data && !stable.data[0]?.imageManifestUrl);
  const available = (id: string) =>
    status.data?.channels.find((channel) => channel.id === id)?.available === true && !(id === 'stable' && noStable && current !== 'stable');
  const stableAction = plan && (plan.operation === 'downgrade' ? 'Downgrade' : compare(plan.targetTag, plan.currentTag) > 0 ? 'Upgrade' : 'Continue');

  return (
    <section className="release-channel-settings" aria-labelledby={`${id}-title`}>
      <div className="release-channel-row">
        <div className="release-channel-heading">
          <h2 id={`${id}-title`}>Release channel</h2>
        </div>
        {status.data && !status.isError ? (
          <fieldset part="choices" className="release-channel-switch" aria-labelledby={`${id}-title`} aria-busy={busy} data-channel={current}>
            {(['stable', 'nightly'] as const).map((channel) => (
              <button
                part="button"
                key={channel}
                type="button"
                aria-pressed={current === channel}
                onClick={() => void chooseChannel(channel)}
                disabled={!operator || !available(channel) || busy}
              >
                {current === channel ? (
                  <motion.span
                    part="choices.mark"
                    className="release-channel-selection"
                    layout="position"
                    layoutId={`${id}-selection`}
                    transition={selectionMotion}
                    initial={false}
                    aria-hidden="true"
                  />
                ) : null}
                <span className="orbis-control-label">{channel === 'stable' ? 'Stable' : 'Preview'}</span>
              </button>
            ))}
          </fieldset>
        ) : null}
      </div>
      <div className="release-channel-state" aria-live="polite">
        {status.isPending ? <output>Reading release channels…</output> : null}
        {status.isError ? (
          <InlineFeedback>
            <p>{releaseChannelErrorMessage(status.error, 'Release channel status could not be read. Check the server connection and try again.')}</p>
            <Button variant="outline" onClick={() => void status.refetch()}>
              Try again
            </Button>
          </InlineFeedback>
        ) : null}
        {status.data ? (
          <>
            {busy && !dialog ? <output className="release-channel-note">Changing release channel…</output> : null}
            {noStable ? <p className="release-channel-note">There is no stable release yet.</p> : null}
            {operator ? null : <p className="release-channel-note">An operator account is required to change the release channel.</p>}
            {error && !dialog ? <InlineFeedback className="release-channel-page-feedback">{error}</InlineFeedback> : null}
          </>
        ) : null}
      </div>
      {operator ? (
        <div className="release-channel-row release-channel-versions">
          <div className="release-channel-heading">
            <h2 id={`${id}-versions`}>Other versions</h2>
          </div>
          <Button asChild variant="outline">
            <a href="/recovery/#versions" aria-describedby={`${id}-versions`}>
              Choose in Sentinel
            </a>
          </Button>
        </div>
      ) : null}

      <Dialog open={dialog === 'nightly'} onOpenChange={closeDialog}>
        <PressedDialogContent kind="question" busy={busy} size="md" className="release-channel-dialog" aria-describedby={`${id}-nightly-description`}>
          <DialogHeader>
            <DialogTitle>Choose Preview?</DialogTitle>
          </DialogHeader>
          <DialogDescription id={`${id}-nightly-description`}>
            Preview can contain bugs and unfinished features. Returning to Stable requires a compatible Stable installation.
          </DialogDescription>
          {error ? <DialogFeedback>{error}</DialogFeedback> : null}
          <DialogFooter className="release-channel-dialog-actions">
            <Button data-cancel variant="outline" onClick={() => closeDialog(false)} disabled={busy}>
              Keep Stable
            </Button>
            <Button intent="primary" onClick={() => void enroll('nightly')} loading={busy}>
              Choose Preview
            </Button>
          </DialogFooter>
        </PressedDialogContent>
      </Dialog>

      <Dialog open={dialog === 'stable'} onOpenChange={closeDialog}>
        <DialogContent
          kind="question"
          busy={busy}
          size="md"
          presentation="confirmation"
          className="release-channel-dialog"
          aria-describedby={`${id}-stable-description`}
        >
          <DialogHeader>
            <DialogTitle>Switch to Stable</DialogTitle>
          </DialogHeader>
          <DialogDescription id={`${id}-stable-description`}>
            Switching to Stable installs the latest Stable version. Confirm the compatibility details before installation.
          </DialogDescription>
          {busy && !plan ? (
            <DialogSection>
              <p>Checking Stable compatibility…</p>
            </DialogSection>
          ) : null}
          {plan ? (
            <DialogSection className="release-channel-plan">
              {plan.forced ? (
                <DialogFeedback>
                  This forced installation can make current data unreadable or leave the server unusable. Continue only with a recovery backup and an
                  accepted risk.
                </DialogFeedback>
              ) : null}
              <dl>
                {[
                  ['Current version', formatOrbisVersion(plan.currentTag)],
                  ['Target version', formatOrbisVersion(plan.targetTag)],
                  ['Action', stableAction],
                  ['Compatibility', plan.compatibility],
                  plan.backupPolicy === 'none'
                    ? ['Data backup', 'No automatic backup']
                    : ['Snapshot size', `${(plan.snapshotBytes / 1024 / 1024).toFixed(1)} MB`],
                  ['Applications', plan.appsMustBeStopped ? 'Must be stopped during installation' : 'Can remain running'],
                ].map(([term, detail]) => (
                  <div key={term}>
                    <dt>{term}</dt>
                    <dd>{detail}</dd>
                  </div>
                ))}
              </dl>
              {plan.warnings.length ? (
                <div className="release-channel-warnings" role="note">
                  <strong>Warnings</strong>
                  <ul>
                    {plan.warnings.map((warning, index) => (
                      <li key={`${index}-${warning}`}>{warning}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <label className="release-channel-acknowledge">
                <input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
                <span>I understand these compatibility details.</span>
              </label>
            </DialogSection>
          ) : null}
          {planError ? (
            <DialogFeedback>
              <p>{planError}</p>
              {canForce ? (
                <p>
                  Force can continue without the normal compatibility approval and may leave this server unusable. Only continue if you understand and
                  accepted that risk.
                </p>
              ) : null}
            </DialogFeedback>
          ) : null}
          {error ? <DialogFeedback>{error}</DialogFeedback> : null}
          <DialogFooter className="release-channel-dialog-actions">
            <Button data-cancel variant="outline" onClick={() => closeDialog(false)} disabled={busy}>
              Cancel
            </Button>
            {canForce && !plan ? (
              <Button intent="danger" onClick={() => void beginStableReview(true)} loading={busy}>
                {busy ? 'Checking…' : 'Force install'}
              </Button>
            ) : null}
            {plan ? (
              <Button intent={plan.forced ? 'danger' : 'primary'} onClick={() => void applyStable()} disabled={!accepted || busy} loading={busy}>
                {busy ? 'Installing…' : plan.forced ? 'Force install' : stableAction}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
