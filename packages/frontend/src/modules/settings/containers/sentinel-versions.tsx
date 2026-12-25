import { SentinelSelect } from './sentinel-select';
import { sentinelReason, sentinelRequest } from './sentinel-access';
import { recoveryReleaseOperation, type OrbisReleaseChannel } from '@runtipi/common/schemas/orbis-release-channel';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { armStartedOperation, operationContinuityStorage } from '@/components/recovery-progress/operation-continuity';
import { validCoreUpdate, type CoreUpdateOperation } from '@/desktop/core-update-state';
import { formatOrbisVersion, orbisRelease } from '@/desktop/orbis-version';

type Choice = { tag: string; operation: CoreUpdateOperation };
type Catalog = { installed: string; channel: OrbisReleaseChannel; complete: boolean; offline: string | null; versions: Choice[] };
type Review = { currentTag: string; targetTag: string; operation: CoreUpdateOperation; identity: string; warnings: string[] };

/** One that was requested here and has not appeared yet, or did not appear at all. */
export type Installation = 'starting' | 'missing' | null;

export const versionQueryKey = ['sentinel-versions'];

type SentinelVersionsProps = {
  token: string;
  blocked: boolean;
  dashboard: boolean;
  installation: Installation;
  onSubmitting: (value: boolean) => void;
  onInstall: (jobId: string) => void;
};

export function SentinelVersions({ token, blocked, dashboard, installation, onSubmitting, onInstall }: SentinelVersionsProps) {
  const [tag, setTag] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const lock = useRef(false);
  const starting = installation === 'starting';
  const control = <T,>(body: object, signal?: AbortSignal) => sentinelRequest<T>('control', { ...body, recoveryToken: token }, signal);
  const catalog = useQuery({
    queryKey: versionQueryKey,
    retry: false,
    refetchOnWindowFocus: false,
    gcTime: 0,
    queryFn: ({ signal }) => control<Catalog>({ action: 'versions' }, signal),
  });
  const data = catalog.data;
  const choices = data?.versions.filter((entry) => entry.operation === recoveryReleaseOperation(entry.tag, data.installed, data.channel)) ?? [];
  const choice = choices.find((entry) => entry.tag === tag);
  const plan = useMutation({
    meta: { invalidates: false },
    retry: false,
    mutationFn: async (target: Choice) => {
      const review = await control<Review>({ action: 'review-version', tag: target.tag });
      if (
        review.currentTag !== data?.installed ||
        review.targetTag !== target.tag ||
        review.operation !== target.operation ||
        typeof review.identity !== 'string' ||
        !Array.isArray(review.warnings)
      )
        throw new Error();
      return review;
    },
  });
  const review = plan.data;
  const apply = useMutation({
    retry: false,
    mutationFn: async ({ identity, operation, targetTag }: Review) => {
      const { jobId } = await control<{ jobId: string }>({ action: 'install-version', tag: targetTag, identity });
      if (!validCoreUpdate(jobId, targetTag)) throw new Error();
      onSubmitting(false);
      onInstall(jobId);
      plan.reset();
      lock.current = false;
      if (!dashboard) return;
      const storage = operationContinuityStorage();
      if (storage) armStartedOperation(jobId, operation, storage, Date.now(), targetTag);
      window.location.replace('/updates');
    },
    onError: (error) => {
      const rejected = 'status' in error && Number(error.status) >= 400 && Number(error.status) < 500;
      setUncertain(!rejected);
      lock.current = false;
      onSubmitting(false);
      plan.reset();
    },
  });
  const downgrade = choice?.operation === 'downgrade';
  const action = downgrade ? 'Downgrade' : 'Update';
  const busy = apply.isPending || starting || plan.isPending;
  const ready = review && choice && review.targetTag === choice.tag && review.currentTag === data?.installed && review.operation === choice.operation;
  return (
    <section className="control-review" aria-label="Switch Orbis version">
      <h2>Switch Orbis version</h2>
      {blocked ? <output>Wait for the update to finish, or stop it, before installing another version.</output> : null}
      {installation === 'missing' ? <p role="alert">The installation did not start. Check the system status, then try again.</p> : null}
      {uncertain ? (
        <>
          <output>Check whether the installation started before trying again.</output>
          <a className="btn" href="/updates">
            View updates
          </a>
        </>
      ) : starting ? (
        <output>The installation has started. Its progress appears here in a moment.</output>
      ) : catalog.isError ? (
        <>
          <p role="alert">{sentinelReason(catalog.error) ?? 'Versions could not be loaded.'}</p>
          <button type="button" disabled={catalog.isFetching} onClick={() => void catalog.refetch()}>
            Retry
          </button>
        </>
      ) : data ? (
        <>
          <p>
            {formatOrbisVersion(data.installed)} installed · {data.channel === 'stable' ? 'Stable' : 'Preview'}
          </p>
          {data.offline ? (
            <output>
              {data.offline}
              {choices.length ? ' These versions are already on this server.' : null}
            </output>
          ) : null}
          {ready ? (
            <>
              <strong>
                {action} to {orbisRelease(tag)}?
              </strong>
              <p>Orbis will restart. Orbis will make a recovery backup first.</p>
              {review.warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
            </>
          ) : (
            <>
              {choices.length ? (
                <SentinelSelect
                  label="Choose a version"
                  value={choice?.tag ?? ''}
                  disabled={busy}
                  placeholder="Select a release"
                  options={choices.map((entry) => ({
                    value: entry.tag,
                    label: `${formatOrbisVersion(entry.tag)} · ${entry.operation === 'downgrade' ? 'Downgrade' : 'Update'}`,
                  }))}
                  onValueChange={(value) => {
                    setTag(value);
                    plan.reset();
                    apply.reset();
                  }}
                />
              ) : (
                <p>No other eligible versions are available.</p>
              )}
              {data.complete || data.offline ? null : <output>Only part of the release history is available.</output>}
              {plan.isError ? (
                <p role="alert">{sentinelReason(plan.error) ?? 'Orbis could not verify this version. Try again or choose another release.'}</p>
              ) : null}
              {apply.isError ? <p role="alert">{sentinelReason(apply.error) ?? 'The installation was declined. Review the version again.'}</p> : null}
            </>
          )}
          {downgrade ? <p>A downgrade removes newer features and security fixes.</p> : null}
        </>
      ) : (
        <output>Checking available versions…</output>
      )}
      {!uncertain && !blocked && !starting && !catalog.isError && choices.length > 0 ? (
        <div className="return-actions">
          {ready ? (
            <button type="button" className="quiet" disabled={apply.isPending} onClick={() => plan.reset()}>
              Cancel
            </button>
          ) : null}
          <button
            type="button"
            disabled={!choice || busy || catalog.isFetching}
            onClick={() => {
              if (!choice || busy || lock.current) return;
              if (!ready) {
                plan.mutate(choice);
                return;
              }
              lock.current = true;
              onSubmitting(true);
              apply.mutate(review);
            }}
          >
            {busy ? (apply.isPending ? 'Starting…' : 'Checking…') : ready ? action : 'Review version'}
          </button>
        </div>
      ) : null}
    </section>
  );
}
