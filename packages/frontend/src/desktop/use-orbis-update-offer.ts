import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useAppContext } from '@/context/app-context';
import { availableOrbisUpdate, orbisUpdateNoticeOptions, type OrbisBuild } from './orbis-release';
import { orbisUpdateEligibilityOptions } from './core-update-api';
import { coreHostCanPlan, type CoreUpdateStatus } from './core-update-state';
import { orbisReleaseChannelsOptions } from './release-channels';

// The workspace owns discovery. All surfaces read the same offer, including
// while a refresh, compatibility check or installation is in progress.
export function useOrbisUpdateOffer(host: UseQueryResult<CoreUpdateStatus>, build: UseQueryResult<OrbisBuild>, visible: boolean, busy: boolean) {
  const { user } = useAppContext();
  const channels = useQuery({ ...orbisReleaseChannelsOptions(), enabled: visible });
  const releases = useQuery(orbisUpdateNoticeOptions(visible && Boolean(channels.data) && !channels.isError, channels.data?.current));
  const latest = build.data?.internalBuild || channels.isError || releases.isError ? undefined : releases.data?.[0];
  const installed = build.data?.version;
  const base = build.data?.runtipiCompatibility?.replace(/^v/, '') ?? '';
  const orbisUpdateAvailable = !build.isError && availableOrbisUpdate(latest, build.data);
  const eligibilityOptions = orbisUpdateEligibilityOptions(
    latest?.tag ?? '',
    user.id,
    installed ?? '',
    base,
    host.data?.capabilities?.includes('runtipi-412-update.v1') === true,
  );
  const eligibility = useQuery({
    ...eligibilityOptions,
    enabled: visible && !busy && user.operator && orbisUpdateAvailable && Boolean(base && host.data?.available),
  });
  const releaseEligible = eligibility.isSuccess && eligibility.data.hostUpdateSupported;
  const canPlan = Boolean(
    !busy && user.operator && !host.isError && base && coreHostCanPlan(host.data, installed) && orbisUpdateAvailable && releaseEligible,
  );
  return {
    host,
    build,
    channels,
    releases,
    latest,
    installed,
    orbisUpdateAvailable,
    eligibilityOptions,
    eligibility,
    releaseEligible,
    busy,
    canPlan,
    release: canPlan ? latest : undefined,
  };
}
