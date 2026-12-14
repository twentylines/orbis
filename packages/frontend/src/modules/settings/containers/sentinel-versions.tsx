import { recoveryReleaseOperation, type OrbisReleaseChannel } from '@runtipi/common/schemas/orbis-release-channel';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { armStartedOperation, operationContinuityStorage } from '@/components/recovery-progress/operation-continuity';
import { hostRequest, applyCoreUpdate } from '@/desktop/core-update-api';
import { duringCoreUpdateRequest, forgetSubmittedCoreUpdate } from '@/desktop/core-update-request';
import { validCoreUpdate, type CoreUpdateOperation } from '@/desktop/core-update-state';
import { formatOrbisVersion } from '@/desktop/orbis-version';
import { useReviewExpired } from '@/desktop/use-review-expired';

type Choice = { tag: string; operation: CoreUpdateOperation };
type Catalog = { installed: string; channel: OrbisReleaseChannel; complete: boolean; minimum: string; versions: Choice[] };
type Review = {
  currentTag: string;
  targetTag: string;
  planId: string;
  operation: CoreUpdateOperation;
  expiresAt: number;
  warnings: string[];
  backupPolicy?: 'automatic' | 'none';
  appsMustBeStopped: boolean;
  forced: boolean;
};

export const versionQueryKey = ['sentinel-versions'];

export function SentinelVersions({
  blocked,
  onBack,
  onSubmitting,
}: {
  blocked: boolean;
  onBack: () => void;
  onSubmitting: (value: boolean) => void;
}) {
  const [tag, setTag] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const lock = useRef(false);
  const catalog = useQuery({
    queryKey: versionQueryKey,
    enabled: !blocked,
    retry: false,
    refetchOnWindowFocus: false,
    gcTime: 0,
    queryFn: ({ signal }) => hostRequest<Catalog>('versions', undefined, signal),
  });
  const data = catalog.data;
  const choices = data?.versions.filter((entry) => entry.operation === recoveryReleaseOperation(entry.tag, data.installed, data.channel)) ?? [];
  const choice = choices.find((entry) => entry.tag === tag);
  const plan = useMutation({
    meta: { invalidates: false },
    retry: false,
    mutationFn: async (target: Choice) => {
      const review = await hostRequest<Review>('versions/plan', { tag: target.tag });
      if (
        review.currentTag !== data?.installed ||
        review.targetTag !== target.tag ||
        review.operation !== target.operation ||
        !validCoreUpdate(review.planId, target.tag) ||
        !Number.isFinite(review.expiresAt) ||
        review.forced !== false ||
        !Array.isArray(review.warnings)
      )
        throw new Error();
      return review;
    },
  });
  const review = plan.data;
  const expired = useReviewExpired(review?.expiresAt);
  const apply = useMutation({
    retry: false,
    mutationFn: async ({ planId, operation, targetTag }: Review) => {
      await duringCoreUpdateRequest(
        async (submitted) => {
          submitted(planId);
          const result = await applyCoreUpdate(planId, targetTag, 'versions/apply');
          if (result.jobId !== planId) throw new Error();
          const storage = operationContinuityStorage();
          if (storage) armStartedOperation(planId, operation, storage, Date.now(), targetTag);
          forgetSubmittedCoreUpdate(planId);
          window.location.replace('/updates');
        },
        { operation, targetTag },
      );
    },
    onError: (error, attempt) => {
      const rejected = 'status' in error && Number(error.status) >= 400 && Number(error.status) < 500;
      if (rejected) forgetSubmittedCoreUpdate(attempt.planId);
      setUncertain(!rejected);
      lock.current = false;
      onSubmitting(false);
      plan.reset();
    },
  });
  const downgrade = choice?.operation === 'downgrade';
  const action = downgrade ? 'Downgrade' : 'Update';
  const busy = apply.isPending || plan.isPending;
  const ready = review && choice && review.targetTag === choice.tag && review.currentTag === data?.installed && review.operation === choice.operation;
  return (
    <section className="control-review" aria-label="Orbis versions">
      <h2>Orbis versions</h2>
      {uncertain ? (
        <>
          <output>Check whether the installation started before trying again.</output>
          <a className="btn" href="/updates">
            View updates
          </a>
        </>
      ) : blocked ? (
        <output>Wait until Orbis is healthy and idle to change versions.</output>
      ) : catalog.isError ? (
        <>
          <p role="alert">Versions could not be loaded.</p>
          <button type="button" disabled={catalog.isFetching} onClick={() => void catalog.refetch()}>
            Retry
          </button>
        </>
      ) : data ? (
        <>
          <p>
            {formatOrbisVersion(data.installed)} installed · {data.channel === 'stable' ? 'Stable' : 'Nightly'}
          </p>
          {ready ? (
            <>
              <strong>
                {action} to {formatOrbisVersion(tag)}?
              </strong>
              <p>
                Orbis will restart. {review.appsMustBeStopped ? 'Running apps will be stopped. ' : ''}
                {review.backupPolicy === 'automatic'
                  ? 'Orbis will make a recovery backup first.'
                  : 'This change does not include an automatic backup.'}
              </p>
              {review.warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
              {expired ? <output>This review expired. Review the version again.</output> : null}
            </>
          ) : (
            <>
              {choices.length ? (
                <label>
                  Choose a version
                  <select
                    value={choice?.tag ?? ''}
                    disabled={busy}
                    onChange={(event) => {
                      setTag(event.target.value);
                      plan.reset();
                      apply.reset();
                    }}
                  >
                    <option value="">Select a release</option>
                    {choices.map((entry) => (
                      <option key={entry.tag} value={entry.tag}>
                        {formatOrbisVersion(entry.tag)} · {entry.operation === 'downgrade' ? 'Downgrade' : 'Update'}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p>No other eligible versions are available.</p>
              )}
              <p>
                Versions start at {data.minimum}.{data.channel === 'nightly' ? ' Earlier betas are available only within your current version.' : ''}
              </p>
              {data.complete ? null : <output>Only part of the release history is available.</output>}
              {plan.isError ? (
                <p role="alert">
                  {'canForce' in plan.error && plan.error.canForce
                    ? 'This version cannot safely use your current data. Choose another version.'
                    : 'Orbis could not verify this version. Try again or choose another release.'}
                </p>
              ) : null}
              {apply.isError ? <p role="alert">The installation was declined. Review the version again.</p> : null}
            </>
          )}
          {downgrade ? <p>A downgrade removes newer features and security fixes.</p> : null}
        </>
      ) : (
        <output>Checking available versions…</output>
      )}
      <div className="return-actions">
        <button type="button" className="quiet" disabled={apply.isPending} onClick={ready ? () => plan.reset() : onBack}>
          {ready ? 'Cancel' : 'Back to overview'}
        </button>
        {!uncertain && !blocked && !catalog.isError && choices.length > 0 ? (
          <button
            type="button"
            disabled={!choice || busy || catalog.isFetching}
            onClick={() => {
              if (!choice || busy || lock.current) return;
              if (!ready || expired || review.expiresAt <= Date.now()) {
                plan.mutate(choice);
                return;
              }
              lock.current = true;
              onSubmitting(true);
              apply.mutate(review);
            }}
          >
            {busy ? (apply.isPending ? 'Starting…' : 'Checking…') : ready && !expired ? action : 'Review version'}
          </button>
        ) : null}
      </div>
    </section>
  );
}
