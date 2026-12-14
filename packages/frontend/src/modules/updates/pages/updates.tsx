import { RecoveryProgressBar } from '@/components/recovery-progress/recovery-progress';
import { AnimatePresence } from 'framer-motion';
import { PackagePages } from './package-pages';
import { UpdateDownloadButton } from './update-download-button';
import { hostRequest, orbisUpdateEligibilityOptions, type ReleaseCompatibility } from '@/desktop/core-update-api';
import { useInstallReview } from './core-install-notice';
import {
  applyPackageUpdate,
  type PackageReview,
  packageRestartRequired,
  packageUpdateLimit,
  selectedPackageNames,
  startPackageUpdate,
} from '../package-updates';
import { UpdateDownloadProgress } from '@/components/recovery-progress/update-download-progress';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { OrbisReleaseNotes } from './orbis-release-notes';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { useAppContext } from '@/context/app-context';
import {
  IconAlertTriangle,
  IconBrandGithub,
  IconBrandRedhat,
  IconBrandUbuntu,
  IconDeviceDesktopCog,
  IconPackage,
  IconPower,
  IconServerCog,
  IconSettings,
} from '@tabler/icons-react';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { useWindowVisible } from '@/desktop/window-visibility';
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import './updates.css';
import { useCluster } from '@/desktop/cluster';
import { ClusterUpdates } from '@/desktop/cluster-updates';
import { UpdateAllButton } from '@/modules/app/components/update-all-button/update-all-button';
import { SystemUpdateProgress, UpdateRequestError } from './system-update-progress';
import { UpdateCheckButton } from './update-check-button';
import { compatibilityReviewTime, useCompatibilityResult } from './use-compatibility-result';
import { useHostUpdateWatch, serverRestartQueryKey, type ServerRestartStatus } from '@/desktop/host-update-watch';
import { coreHostCanPlan, type CoreUpdateStatus, coreUpdatePhaseMessage, coreUpdateTitle, coreWatchIsActive } from '@/desktop/core-update-state';
import { installedOrbisBuildOptions, orbisReleaseErrorMessage, orbisReleasesOptions, newerOrbisRelease } from '@/desktop/orbis-release';
import { useReviewExpired } from '@/desktop/use-review-expired';
import { orbisReleaseChannelsOptions, releaseChannelErrorMessage } from '@/desktop/release-channels';
import { formatOrbisVersion } from '@/desktop/orbis-version';
import { SentinelStatus } from './sentinel-status';
import { useSentinelUpdateProgress } from '../sentinel-update-progress';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { useTasks } from '@/desktop/tasks';
import { appUpdateMutationKey } from '@/modules/app/components/app-update-review/use-app-update';
import { ApplicationUpdateRow, applicationUpdateActivity, applicationUpdateStatus, isAppUpdateAvailable } from './application-update-row';
import endeavourLogo from './distributions/endeavouros.svg';
import fedoraLogo from './distributions/fedora.svg';
import archlinuxLogo from './distributions/archlinux.svg';
import raspberrypiLogo from './distributions/raspberrypi.svg';
import centosLogo from './distributions/centos.svg';
import almalinuxLogo from './distributions/almalinux.svg';
import rockylinuxLogo from './distributions/rockylinux.svg';
import opensuseLogo from './distributions/opensuse.svg';
import linuxmintLogo from './distributions/linuxmint.svg';
import manjaroLogo from './distributions/manjaro.svg';
import alpinelinuxLogo from './distributions/alpinelinux.svg';
import nixosLogo from './distributions/nixos.svg';
import gentooLogo from './distributions/gentoo.svg';
import elementaryLogo from './distributions/elementary.svg';
import poposLogo from './distributions/popos.svg';
import zorinLogo from './distributions/zorin.svg';
import debianLogo from './debian-open-use.svg';

type HostPlan = {
  canDownload?: boolean;
  planId: string;
  currentTag: string;
  targetTag: string;
  targetDigest: string;
  snapshotBytes: number;
  appsMustBeStopped: boolean;
  backupPolicy?: 'none' | 'automatic';
};
type HostPackage = {
  name: string;
  installedVersion: string;
  candidateVersion: string;
  downloadBytes: number | null;
  security: boolean;
  ready?: boolean;
  sources: Array<{ origin: string | null; archive: string | null; site: string | null; trusted: boolean }>;
};
type HostPackageInventory = {
  manager?: 'apt' | 'packagekit';
  setupPackages?: string[];
  fullUpgradeOnly?: boolean;
  available: boolean;
  reason?: string;
  operatingSystem?: string;
  checkedAt?: string;
  indexesUpdatedAt?: string | null;
  rebootRequired?: boolean;
  packageCount?: number;
  readiness?: 'available' | 'unavailable';
  readyPackageCount?: number;
  deferredPackageCount?: number;
  truncated?: boolean;
  packages?: HostPackage[];
};
type HostPackageChangelog = {
  name: string;
  candidateVersion: string;
  available: boolean;
  source: string;
  body?: string;
  truncated?: boolean;
  reason?: string;
};
type HostPackageJob = {
  id: string;
  kind?: 'refresh' | 'smart-tools' | 'setup';
  retryable?: boolean;
  state: 'queued' | 'running' | 'complete' | 'failed' | 'interrupted';
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  message?: string;
  rebootRequired?: boolean;
  operationCount?: number;
  output?: { text: string; bytes: number; truncated: boolean; updatedAt: number | null };
};
type HostPackageJobStatus = { available: boolean; job: HostPackageJob | null };

const distributions = [
  { name: /^ubuntu(?:\s|$)/i, brand: 'ubuntu' },
  { name: /^debian(?:\s|$)/i, brand: 'debian', logo: debianLogo },
  { name: /^fedora(?:\s|$)/i, brand: 'fedora', logo: fedoraLogo },
  { name: /^arch(?: linux)?(?:\s|$)/i, brand: 'archlinux', logo: archlinuxLogo },
  { name: /^(?:raspberry pi os|raspbian)(?:\s|$)/i, brand: 'raspberrypi', logo: raspberrypiLogo },
  { name: /^centos(?:\s|$)/i, brand: 'centos', logo: centosLogo },
  { name: /^almalinux(?:\s|$)/i, brand: 'almalinux', logo: almalinuxLogo },
  { name: /^rocky linux(?:\s|$)/i, brand: 'rockylinux', logo: rockylinuxLogo },
  { name: /^opensuse(?:\s|$)/i, brand: 'opensuse', logo: opensuseLogo },
  { name: /^linux mint(?:\s|$)/i, brand: 'linuxmint', logo: linuxmintLogo },
  { name: /^endeavouros(?:\s|$)/i, brand: 'endeavouros', logo: endeavourLogo },
  { name: /^manjaro(?:\s|$)/i, brand: 'manjaro', logo: manjaroLogo },
  { name: /^alpine linux(?:\s|$)/i, brand: 'alpinelinux', logo: alpinelinuxLogo },
  { name: /^nixos(?:\s|$)/i, brand: 'nixos', logo: nixosLogo },
  { name: /^gentoo(?:\s|$)/i, brand: 'gentoo', logo: gentooLogo },
  { name: /^elementary os(?:\s|$)/i, brand: 'elementary', logo: elementaryLogo },
  { name: /^pop!_os(?:\s|$)/i, brand: 'popos', logo: poposLogo },
  { name: /^zorin os(?:\s|$)/i, brand: 'zorin', logo: zorinLogo },
  { name: /^red hat enterprise linux(?:\s|$)/i, brand: 'redhat' },
] as const;

function OperatingSystemArtwork({ name }: { name: string }) {
  const distribution = distributions.find((item) => item.name.test(name));
  const brand = distribution?.brand ?? 'system';
  return (
    <div className="desktop-updates-artwork" data-brand={brand} aria-hidden="true">
      {brand === 'ubuntu' ? (
        <IconBrandUbuntu stroke={1.75} />
      ) : distribution && 'logo' in distribution ? (
        <img src={distribution.logo} width={48} height={48} alt="" />
      ) : brand === 'redhat' ? (
        <IconBrandRedhat stroke={1.75} />
      ) : (
        <IconDeviceDesktopCog stroke={1.55} />
      )}
    </div>
  );
}

function packageSize(bytes: number | null): string {
  if (bytes === null) return 'Download size unavailable';
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / 1_000_000)} MB download`;
}

function packageSources(sources: HostPackage['sources']): string {
  const labels = sources.map((source) => [source.origin, source.archive].filter(Boolean).join(' · ')).filter(Boolean);
  return [...new Set(labels)].join(', ') || 'Repository unavailable';
}

export default function Updates() {
  const cluster = useCluster();
  if (cluster.merged || (cluster.selectedServer && !cluster.selectedServer.local)) return <ClusterUpdates />;
  return <LocalUpdates />;
}

export async function checkUpdateSources(
  pending: { current: boolean },
  {
    blocked,
    onChecking,
    checkOrbis,
    checkSystem,
  }: {
    blocked: boolean;
    onChecking: (value: boolean) => void;
    checkOrbis: () => Promise<unknown>;
    checkSystem?: () => Promise<unknown>;
  },
) {
  if (blocked || pending.current) return;
  pending.current = true;
  onChecking(true);
  try {
    const orbis = Promise.resolve().then(checkOrbis);
    return await Promise.allSettled(checkSystem ? [orbis, Promise.resolve().then(checkSystem)] : [orbis]);
  } finally {
    pending.current = false;
    onChecking(false);
  }
}

function LocalUpdates() {
  const tabsId = useId();
  const location = useLocation();
  const [section, setSection] = useState<'system' | 'apps'>(() =>
    new URLSearchParams(location.search).get('section') === 'apps' ? 'apps' : 'system',
  );
  const install = useInstallReview();
  const transfer = install?.transfer;
  const entry = location.key;
  const lastEntry = useRef(entry);
  const visible = useWindowVisible();
  const sentinelProgress = useSentinelUpdateProgress(visible && section === 'system');
  const { user } = useAppContext();
  const { watch, restart, restartError } = useHostUpdateWatch();
  const queryClient = useQueryClient();
  const restarting = coreWatchIsActive(watch) && watch?.phase === 'offline';
  const [restartPlan, setRestartPlan] = useState<{ planId: string; expiresAt: number; rebootRequired: boolean } | null>(null);
  const restartReviewIntent = useRef(0);
  const restartReviewButton = useRef<HTMLButtonElement>(null);
  const [confirmPackages, setConfirmPackages] = useState(false);
  const packageButton = useRef<HTMLButtonElement>(null);
  // The host restart protocol timestamps are Unix seconds.
  const restartReviewExpired = useReviewExpired(restartPlan ? restartPlan.expiresAt * 1000 : undefined);
  const closeRestartReview = () => {
    restartReviewIntent.current += 1;
    setRestartPlan(null);
  };
  const systemActionFocus = useRef<HTMLButtonElement | null>(null);
  const checkingUpdates = useRef(false);
  const [checking, setChecking] = useState(false);
  const [animateCheck, setAnimateCheck] = useState(false);
  const reviewRestart = useMutation({
    meta: { invalidates: false },
    mutationFn: () => hostRequest<NonNullable<typeof restartPlan>>('restart/plan', {}),
    onMutate: () => ({ intent: ++restartReviewIntent.current }),
    onSuccess: (value, _variables, context) => {
      if (context?.intent === restartReviewIntent.current) {
        applyRestart.reset();
        setRestartPlan(value);
      }
    },
  });
  const applyRestart = useMutation({
    mutationFn: (planId: string) => hostRequest<{ jobId: string; state: 'restarting' }>('restart/apply', { planId }),
    onSuccess: (result) => {
      setRestartPlan(null);
      queryClient.setQueryData<ServerRestartStatus>(serverRestartQueryKey, {
        available: true,
        job: {
          id: result.jobId,
          state: 'restarting',
          createdAt: Date.now() / 1000,
          message: 'The page will reload automatically when the server is ready.',
        },
      });
      void queryClient.invalidateQueries({ queryKey: serverRestartQueryKey });
    },
    onError: () => {
      setRestartPlan(null);
      void queryClient.invalidateQueries({ queryKey: serverRestartQueryKey });
    },
  });
  const [packageSearch, setPackageSearch] = useState('');
  const [selectedPackage, setSelectedPackage] = useState<string | null>(null);
  const systemPackages = useQuery({
    queryKey: ['orbis-host-packages'],
    queryFn: ({ signal }) => hostRequest<HostPackageInventory>('packages', undefined, signal),
    enabled: visible && user?.operator === true,
    staleTime: 60_000,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    retry: false,
  });
  const fullUpgrade = systemPackages.data?.fullUpgradeOnly === true;
  const manager = systemPackages.data?.manager === 'packagekit' ? 'PackageKit' : 'APT';
  const readinessKnown = systemPackages.data?.readiness === 'available';
  const readyPackageCount = readinessKnown ? (systemPackages.data?.readyPackageCount ?? 0) : 0;
  const deferredPackageCount = readinessKnown ? (systemPackages.data?.deferredPackageCount ?? 0) : 0;
  const [chosenPackages, setSelectedPackages] = useState<string[] | null>(null);
  const selectedPackages = useMemo(
    () => selectedPackageNames(readinessKnown ? (systemPackages.data?.packages ?? []) : [], fullUpgrade ? null : chosenPackages),
    [readinessKnown, systemPackages.data?.packages, chosenPackages, fullUpgrade],
  );
  const selectedNames = useMemo(() => new Set(selectedPackages), [selectedPackages]);
  const [packageRequestStage, setPackageRequestStage] = useState<'checking' | 'starting'>('checking');
  const lastReviewScope = useRef({ section, entry });
  useLayoutEffect(() => {
    const previous = lastReviewScope.current;
    if (previous.section !== section || previous.entry !== entry) {
      lastReviewScope.current = { section, entry };
      setRestartPlan(null);
      setConfirmPackages(false);
    }
    return () => {
      restartReviewIntent.current += 1;
    };
  }, [section, entry]);
  const lastRefreshedCoreJob = useRef<string | null>(null);
  const lastRefreshedPackageJob = useRef<string | null>(null);
  const apps = useQuery({
    ...getInstalledAppsOptions(),
    enabled: visible,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });
  const build = useQuery({
    ...installedOrbisBuildOptions(),
    enabled: visible,
    staleTime: 60_000,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });
  const channels = useQuery({ ...orbisReleaseChannelsOptions(), enabled: visible });
  const lastCoreReview = useCompatibilityResult<ReleaseCompatibility>('update', user.id, build.data?.version ?? '');
  const checkingCore = lastCoreReview?.status === 'pending';
  const releases = useQuery({
    ...orbisReleasesOptions(channels.data?.current),
    enabled: visible && Boolean(channels.data) && !channels.isError,
    staleTime: 60_000,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });
  const appTasks = useTasks(section === 'apps');
  const appTasksUnresolved = section === 'apps' && !appTasks.data;
  const activeUpdates = useMemo(() => applicationUpdateActivity(appTasks.data?.tasks ?? []), [appTasks.data]);
  const submittedUrns = useMutationState({
    filters: { mutationKey: appUpdateMutationKey, status: 'pending' },
    select: (mutation) => mutation.options.mutationKey?.[1],
  });
  const submitting = new Set(submittedUrns);
  const appRows = (apps.data?.installed ?? []).flatMap((item) => {
    const urn = item.info.urn;
    const status = applicationUpdateStatus(item, activeUpdates.get(urn), submitting.has(urn));
    return status || (!appTasksUnresolved && !apps.isError && isAppUpdateAvailable(item)) ? [{ item, status }] : [];
  });
  const available = appRows.filter(({ item, status }) => !status && isAppUpdateAvailable(item));
  const latest = build.data?.internalBuild || channels.isError || releases.isError ? undefined : releases.data?.[0];
  const orbisUpdateAvailable = !build.isError && newerOrbisRelease(latest, build.data?.version);
  const host = useQuery({
    queryKey: ['orbis-host-update-status'],
    queryFn: ({ signal }) => hostRequest<CoreUpdateStatus>('status', undefined, signal),
    enabled: visible && user?.operator === true,
    refetchInterval: (query) => (['running', 'recovering'].includes(query.state.data?.job?.state ?? '') ? 4000 : 30_000),
    retry: 1,
  });
  const installedBase = build.data?.runtipiCompatibility?.replace(/^v/, '') ?? '';
  const hostCanChangeBase = host.data?.capabilities?.includes('runtipi-412-update.v1') === true;
  const eligibilityOptions = orbisUpdateEligibilityOptions(latest?.tag ?? '', user.id, build.data?.version ?? '', installedBase, hostCanChangeBase);
  const eligibility = useQuery({
    ...eligibilityOptions,
    enabled: visible && user.operator && orbisUpdateAvailable && Boolean(installedBase && host.data?.available),
  });
  const hostUpdateBlocked = eligibility.data?.hostUpdateSupported === false;
  const releaseEligible = eligibility.data?.hostUpdateSupported === true && !eligibility.isError;
  const packageChangelog = useQuery({
    queryKey: ['orbis-host-package-changelog', selectedPackage],
    queryFn: ({ signal }) =>
      hostRequest<HostPackageChangelog>(`packages/changelog?name=${encodeURIComponent(selectedPackage ?? '')}`, undefined, signal),
    enabled: visible && user?.operator === true && selectedPackage !== null,
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  useEffect(() => {
    if (lastEntry.current === entry) return;
    lastEntry.current = entry;
    void apps.refetch();
    void build.refetch();
    if (channels.data && !channels.isError) void releases.refetch();
    if (user?.operator === true) void systemPackages.refetch();
  }, [entry, apps.refetch, build.refetch, channels.data, channels.isError, releases.refetch, systemPackages.refetch, user?.operator]);
  const packageJob = useQuery({
    queryKey: ['orbis-host-package-job'],
    queryFn: ({ signal }) => hostRequest<HostPackageJobStatus>('packages/job', undefined, signal),
    enabled: visible && user?.operator === true,
    refetchInterval: (query) => (['queued', 'running'].includes(query.state.data?.job?.state ?? '') ? 1500 : 30_000),
    retry: 1,
  });
  const refreshPackages = useMutation({
    meta: { invalidates: false },
    mutationFn: () => hostRequest<{ jobId: string; state: string }>('packages/refresh', {}),
    retry: false,
    onMutate: () => {
      setSelectedPackages(null);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['orbis-host-package-job'] }),
  });
  useEffect(() => {
    const control = systemActionFocus.current;
    if (!control || reviewRestart.isPending) return;
    systemActionFocus.current = null;
    if (reviewRestart.isError && section === 'system' && document.activeElement === document.body && control.isConnected && !control.disabled) {
      control.focus();
    }
  }, [section, reviewRestart.isPending, reviewRestart.isError]);
  const installPackages = useMutation({
    meta: { invalidates: false },
    mutationFn: (names: string[] | PackageReview | 'setup') => {
      if (names === 'setup') return hostRequest<{ jobId: string; state: 'queued' }>('packages/setup', {});
      if (!Array.isArray(names)) {
        setPackageRequestStage('starting');
        return applyPackageUpdate(names, hostRequest);
      }
      const inventory = systemPackages.data?.packages ?? [];
      const requested = new Set(names);
      const selected = inventory.filter((item) => requested.has(item.name));
      if (systemPackages.data?.readiness !== 'available' || selected.length !== names.length || selected.some((item) => item.ready !== true))
        throw new Error('The package list changed. Check for updates before trying again.');
      return startPackageUpdate(selected, hostRequest, setPackageRequestStage);
    },
    retry: false,
    onSuccess: async (result, action) => {
      if ('extras' in result) return;
      await queryClient.cancelQueries({ queryKey: ['orbis-host-package-job'] });
      queryClient.setQueryData<HostPackageJobStatus>(['orbis-host-package-job'], {
        available: true,
        job: { id: result.jobId, state: result.state, kind: action === 'setup' ? 'setup' : undefined, createdAt: Date.now() / 1000 },
      });
      setSelectedPackages(null);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['orbis-host-package-job'] }),
  });
  const packageReview = installPackages.data && 'extras' in installPackages.data ? installPackages.data : null;
  const packageReviewExpired = useReviewExpired(packageReview ? packageReview.expiresAt * 1000 : undefined);
  const reviewCore = useMutation({
    meta: { invalidates: false },
    mutationKey: ['orbis-compatibility', 'update', user.id, build.data?.version ?? ''],
    gcTime: compatibilityReviewTime,
    mutationFn: async (tag: string) => {
      if (!install || !build.data) throw new Error('Reopen Updates to continue.');
      const intent = ++install.intent.current;
      const installed = build.data.version;
      const deadline = Date.now() + compatibilityReviewTime;
      install.setTransfer(null);
      if (tag !== latest?.tag) throw new Error('The selected release changed. Check for updates again.');
      const result = await queryClient.fetchQuery(eligibilityOptions);
      if (intent !== install.intent.current) return;
      if (!result.hostUpdateSupported) return { ...result, installed, deadline, intent };
      const plan = await hostRequest<HostPlan>('plan', { tag });
      if (plan.targetTag !== tag || !plan.planId) throw new Error('The checked release changed. Refresh before updating.');
      if (result.crossesRuntipiBoundary && plan.backupPolicy !== 'automatic')
        throw new Error('The host did not confirm a recovery backup for this base upgrade.');
      if (plan.canDownload === true) {
        while (intent === install.intent.current) {
          if (Date.now() >= deadline) throw new Error('The update plan expired. Check for updates again.');
          const progress = await hostRequest<{ state: string; download?: unknown }>('download', { planId: plan.planId });
          if (progress.state === 'ready') {
            if (intent === install.intent.current && progress.download) install.setTransfer(progress.download);
            break;
          }
          if (progress.state !== 'downloading') throw new Error('Orbis could not download and verify this release. Try again.');
          if (intent !== install.intent.current) return;
          install.setTransfer(progress.download);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
      return { ...result, plan, installed, deadline, intent };
    },
    onSuccess: (result) => {
      if (install && result && result.intent === install.intent.current) install.setReview(result);
    },
    retry: false,
  });
  const coreUpdateKey = ['orbis-compatibility', 'update', user.id, build.data?.version ?? '', 'apply'];
  const coreUpdates = useMutationState({
    filters: { mutationKey: coreUpdateKey, exact: true },
    select: (mutation) => ({ status: mutation.state.status, error: mutation.state.error, submittedAt: mutation.state.submittedAt }),
  });
  const coreUpdatePending = coreUpdates.some((mutation) => mutation.status === 'pending');
  const lastCoreUpdate = [...coreUpdates].sort((a, b) => b.submittedAt - a.submittedAt)[0];
  const recover = useMutation({
    mutationFn: (jobId: string) => hostRequest<{ jobId: string; state: string }>('recover', { jobId }),
    onSuccess: () => void host.refetch(),
  });
  const job = user.operator ? host.data?.job : undefined;
  const corePhase = coreUpdatePhaseMessage(job?.phase);
  const jobBusy = job?.state === 'running' || job?.state === 'recovering';
  const activeWatch = watch && coreWatchIsActive(watch) ? watch : null;
  // The download button stays in place throughout the verified review.
  const reviewing = install?.reviewing;
  const initialisingCore = !activeWatch && !jobBusy && (checkingCore || reviewing || coreUpdatePending);
  const showWatch = activeWatch && (!jobBusy || job?.id !== activeWatch.id) ? activeWatch : null;
  const canPlan = Boolean(
    build.data &&
      orbisUpdateAvailable &&
      releaseEligible &&
      user?.operator === true &&
      !host.isError &&
      coreHostCanPlan(host.data, build.data.version) &&
      !activeWatch,
  );
  const filter = packageSearch.trim().toLocaleLowerCase();
  const matchingPackages = useMemo(() => {
    const packages = systemPackages.data?.packages ?? [];
    return filter ? packages.filter((item) => `${item.name} ${packageSources(item.sources)}`.toLocaleLowerCase().includes(filter)) : packages;
  }, [filter, systemPackages.data]);
  const matchingReadyPackages = useMemo(
    () => (readinessKnown ? matchingPackages.filter((item) => item.ready === true) : []),
    [matchingPackages, readinessKnown],
  );

  const latestPackageJob = user.operator ? packageJob.data?.job : null;
  const packageJobState = latestPackageJob?.state;
  const packageJobBusy = packageJobState === 'queued' || packageJobState === 'running';
  const setupPackages =
    user.operator && !systemPackages.isError && systemPackages.data?.available === false ? systemPackages.data.setupPackages : undefined;
  const needsTools = Boolean(setupPackages?.length);
  const installingSystem = installPackages.isPending || (packageJobBusy && (!latestPackageJob?.kind || latestPackageJob.kind === 'setup'));
  const failedRefresh = packageJob.data?.job?.kind === 'refresh' && (packageJobState === 'failed' || packageJobState === 'interrupted');
  const packageJobNeedsInspection =
    !failedRefresh && latestPackageJob?.retryable !== true && (packageJobState === 'failed' || packageJobState === 'interrupted');
  const packageControlsBlocked =
    refreshPackages.isPending ||
    installPackages.isPending ||
    packageJob.isPending ||
    packageJob.isError ||
    packageJobBusy ||
    packageJobNeedsInspection ||
    jobBusy ||
    job?.state === 'interrupted';
  const packageStatusUnavailable = user.operator && (systemPackages.isError || packageJob.isError || systemPackages.data?.available === false);
  const packageInventory = user.operator && !systemPackages.isError && systemPackages.data?.available ? systemPackages.data : undefined;
  const osName = systemPackages.data?.operatingSystem?.trim() ?? '';
  const refreshSupported = host.data?.capabilities?.includes('packages.refresh.v1') === true;
  const externalPackages = host.data?.capabilities?.includes('packages.external.v1') === true;
  const osChecking = refreshPackages.isPending || (packageJobBusy && latestPackageJob?.kind === 'refresh');
  const scanning = checking || (osChecking && !packageJob.isError);
  const canRefreshPackages =
    user.operator === true &&
    refreshSupported &&
    !host.isError &&
    host.data?.available &&
    host.data?.enrolled &&
    host.data.imageMatches &&
    host.data.coreHealth === 'healthy' &&
    host.data.coreState === 'running' &&
    !packageControlsBlocked &&
    !reviewRestart.isPending &&
    !applyRestart.isPending &&
    !coreWatchIsActive(watch);
  const checkUpdates = () => {
    const checkRelease = async () => {
      const channel = await channels.refetch({ cancelRefetch: false, throwOnError: true });
      if (channel.data) await queryClient.fetchQuery({ ...orbisReleasesOptions(channel.data.current), staleTime: 0 });
      await queryClient.invalidateQueries({ queryKey: ['orbis-update-eligibility', user.id] });
    };
    const checkSystem = canRefreshPackages
      ? () => refreshPackages.mutateAsync()
      : user.operator && packageStatusUnavailable
        ? () => Promise.allSettled([systemPackages.refetch(), packageJob.refetch(), host.refetch()])
        : undefined;
    return checkUpdateSources(checkingUpdates, {
      blocked: !visible || scanning,
      onChecking: (active) => {
        if (active) setAnimateCheck(true);
        setChecking(active);
      },
      checkOrbis: () => Promise.allSettled([checkRelease(), build.refetch(), apps.refetch(), ...(section === 'apps' ? [appTasks.refetch()] : [])]),
      checkSystem,
    });
  };
  const packageUpdateBlocked =
    packageControlsBlocked ||
    host.isError ||
    !host.data?.available ||
    !host.data.enrolled ||
    !host.data.imageMatches ||
    host.data.coreHealth !== 'healthy' ||
    host.data.coreState !== 'running' ||
    !packageJob.data?.available ||
    (!systemPackages.data?.available && !needsTools);
  const packageButtonDisabled =
    (!needsTools && !selectedPackages.length) ||
    packageUpdateBlocked ||
    reviewRestart.isPending ||
    applyRestart.isPending ||
    coreWatchIsActive(watch);
  useEffect(() => {
    if (scanning || packageButtonDisabled || needsTools || readyPackageCount < 1) setConfirmPackages(false);
  }, [scanning, packageButtonDisabled, needsTools, readyPackageCount]);
  const missingHostFeatures = host.data?.available
    ? [
        refreshSupported || externalPackages ? null : 'checking for system updates',
        host.data.capabilities?.includes('restart.v1') ? null : 'server restarts',
        packageInventory && packageInventory.readiness === undefined ? 'package readiness checks' : null,
      ].filter((feature): feature is string => feature !== null)
    : [];
  const matchingSelection =
    matchingReadyPackages.length > 0 &&
    matchingReadyPackages.length <= packageUpdateLimit &&
    matchingReadyPackages.every((item) => selectedNames.has(item.name));
  const matchingSelectionExceedsLimit =
    !matchingSelection && selectedPackages.length + matchingReadyPackages.filter((item) => !selectedNames.has(item.name)).length > packageUpdateLimit;
  useEffect(() => {
    if (job?.state === 'complete' && job.id !== lastRefreshedCoreJob.current) {
      lastRefreshedCoreJob.current = job.id;
      void build.refetch();
    }
  }, [job?.id, job?.state, build.refetch]);
  useEffect(() => {
    const completedId = packageJobState === 'complete' ? packageJob.data?.job?.id : null;
    if (completedId && completedId !== lastRefreshedPackageJob.current) {
      lastRefreshedPackageJob.current = completedId;
      void systemPackages.refetch();
      if (packageJob.data?.job?.kind === 'setup') void host.refetch();
      void queryClient.invalidateQueries({ queryKey: serverRestartQueryKey });
    }
  }, [packageJob.data?.job?.id, packageJob.data?.job?.kind, packageJobState, systemPackages.refetch, host.refetch, queryClient]);

  return (
    <div className="desktop-updates" data-check-transition={animateCheck || undefined}>
      <div className="desktop-updates-toolbar">
        <SelectionGroup className="desktop-updates-tabs" role="tablist" aria-label="Update views">
          {(
            [
              { key: 'system', label: 'System', Icon: IconServerCog, count: readyPackageCount + Number(Boolean(orbisUpdateAvailable)) },
              { key: 'apps', label: 'Applications', Icon: IconPackage, count: appTasks.data && !apps.isError && apps.data ? available.length : null },
            ] as const
          ).map(({ key, label, Icon, count }, index, tabs) => (
            <button
              type="button"
              role="tab"
              key={key}
              id={`${tabsId}-${key}-tab`}
              aria-controls={`${tabsId}-${key}-panel`}
              aria-selected={section === key}
              aria-label={count ? `${label}, ${count} available ${count === 1 ? 'update' : 'updates'}` : undefined}
              tabIndex={section === key ? 0 : -1}
              onClick={() => setSection(key)}
              onKeyDown={(event) => {
                const nextIndex =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? tabs.length - 1
                      : event.key === 'ArrowRight' || event.key === 'ArrowLeft'
                        ? 1 - index
                        : null;
                if (nextIndex === null) return;
                event.preventDefault();
                const next = tabs[nextIndex];
                if (!next) return;
                setSection(next.key);
                document.getElementById(`${tabsId}-${next.key}-tab`)?.focus();
              }}
            >
              <Icon size={18} aria-hidden="true" />
              <span>{label}</span>
              {count ? (
                <span className="desktop-updates-tab-count" aria-hidden="true">
                  {count}
                </span>
              ) : null}
            </button>
          ))}
        </SelectionGroup>
        <div className="desktop-updates-toolbar-actions">
          <UpdateCheckButton checking={scanning} disabled={!visible} onCheck={() => void checkUpdates()} />
          <Link className="desktop-update-action secondary desktop-updates-settings" to="/settings?tab=updates">
            <IconSettings size={18} aria-hidden="true" /> Update settings
          </Link>
        </div>
      </div>
      {scanning ? (
        <output className="desktop-update-scanning" aria-live="polite">
          <strong>Checking for updates…</strong>
          <RecoveryProgressBar label="Checking for updates" variant="scan" />
        </output>
      ) : null}
      <div
        className="desktop-update-views"
        hidden={scanning}
        inert={scanning}
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget && event.animationName === 'update-view-reveal') setAnimateCheck(false);
        }}
      >
        <section
          className="desktop-updates-card desktop-updates-apps"
          id={`${tabsId}-apps-panel`}
          role="tabpanel"
          aria-labelledby={`${tabsId}-apps-tab`}
          hidden={section !== 'apps'}
          tabIndex={-1}
          data-dialog-focus-fallback
        >
          <div className="desktop-updates-card-head">
            <span className="desktop-updates-card-icon">
              <IconPackage size={20} aria-hidden="true" />
            </span>
            <div className="desktop-app-update-title">
              <h2>Applications</h2>
              {available.length > 0 ? <p>{available.length === 1 ? '1 update available' : `${available.length} updates available`}</p> : null}
            </div>
            <div className="desktop-update-actions">
              <Link className="desktop-update-action secondary" to="/apps">
                Manage applications
              </Link>
              {!apps.isError && available.length > 0 && user.operator ? <UpdateAllButton /> : null}
            </div>
          </div>
          {apps.isPending ? <p>Checking installed applications…</p> : null}
          {apps.isError ? <p role="alert">Application updates could not be checked. Try again from Applications.</p> : null}
          {appTasksUnresolved && appTasks.isError ? (
            <div role="alert">
              <p>Application update activity could not be checked.</p>
              <button type="button" className="desktop-update-action secondary" onClick={() => void appTasks.refetch()}>
                Retry
              </button>
            </div>
          ) : null}
          {appTasksUnresolved && !appTasks.isError && !apps.isPending ? <p>Checking application update activity…</p> : null}
          {!appTasksUnresolved && !apps.isError && apps.data && appRows.length === 0 ? <p>Up to date</p> : null}
          <ul className="desktop-updates-app-list">
            <AnimatePresence initial={false}>
              {appRows.map(({ item, status }) => (
                <ApplicationUpdateRow key={item.info.urn} item={item} status={status} operator={user.operator === true} />
              ))}
            </AnimatePresence>
          </ul>
        </section>

        <div
          className="desktop-updates-grid"
          id={`${tabsId}-system-panel`}
          role="tabpanel"
          aria-labelledby={`${tabsId}-system-tab`}
          hidden={section !== 'system'}
        >
          <div className="desktop-release-overview">
            <section className="desktop-updates-card desktop-updates-card-orbis" aria-labelledby={`${tabsId}-orbis-title`}>
              <div className="desktop-updates-product">
                <div className="desktop-updates-card-head desktop-updates-product-head">
                  <h2 id={`${tabsId}-orbis-title`}>Orbis</h2>
                  {build.data && !build.isError ? (
                    <>
                      <p>
                        Installed <strong>{formatOrbisVersion(build.data.version)}</strong>
                      </p>
                      {build.data.internalBuild ? <p className="desktop-build-number">Internal {build.data.internalBuild}</p> : null}
                      {build.data.buildNumber ? <p className="desktop-build-number">Build {build.data.buildNumber}</p> : null}
                    </>
                  ) : null}
                  {build.isPending ? <output>Reading installed version…</output> : null}
                  {build.isError ? <p role="alert">The installed version could not be loaded.</p> : null}
                </div>
                <div className="desktop-updates-product-content">
                  {lastCoreReview?.status === 'error' ? <p role="alert">Check for updates again to review this release.</p> : null}
                  <div className="desktop-update-summary">
                    <div aria-live="polite">
                      {latest ? (
                        <p>
                          {canPlan ? (
                            <>
                              Update available <strong>{formatOrbisVersion(latest.tag)}</strong>
                            </>
                          ) : build.data?.version === latest.tag && !build.isError ? (
                            'Up to date'
                          ) : (
                            <>
                              Latest release <strong>{formatOrbisVersion(latest.tag)}</strong>
                            </>
                          )}
                        </p>
                      ) : null}
                      {orbisUpdateAvailable && eligibility.isLoading ? <output>Checking release compatibility…</output> : null}
                      {orbisUpdateAvailable && hostUpdateBlocked && !eligibility.isError ? (
                        <p>This release requires a supported Orbis Host updater.</p>
                      ) : null}
                      {orbisUpdateAvailable && eligibility.isError ? (
                        <p role="alert">Could not verify update compatibility. Check for updates again.</p>
                      ) : null}
                    </div>
                    <UpdateDownloadButton
                      aria-label="Update"
                      aria-expanded={Boolean(reviewing)}
                      available={Boolean(latest && orbisUpdateAvailable && releaseEligible)}
                      busy={checkingCore || coreUpdatePending || jobBusy || Boolean(activeWatch)}
                      disabled={!canPlan || checkingCore || coreUpdatePending || reviewing}
                      ref={section === 'system' ? install?.setButton : undefined}
                      onClick={() => {
                        if (latest && !queryClient.isMutating({ mutationKey: ['orbis-compatibility', 'update', user.id] }))
                          reviewCore.mutate(latest.tag);
                      }}
                    />
                  </div>
                  <div className="desktop-orbis-release-state" aria-live="polite" aria-busy={channels.isFetching || releases.isFetching}>
                    {channels.isPending ? <output>Checking the selected release channel…</output> : null}
                    {channels.isError ? (
                      <p role="alert">
                        {releaseChannelErrorMessage(channels.error, 'The selected release channel could not be checked.')} Latest release information
                        is hidden until status recovers.
                      </p>
                    ) : null}
                    {channels.data && !channels.isError && releases.isPending ? <output>Checking published Orbis releases…</output> : null}
                    {channels.data && !channels.isError && releases.isError ? (
                      <p role="alert">
                        {orbisReleaseErrorMessage(
                          releases.error,
                          'Published Orbis releases could not be checked. No current or latest release is shown.',
                        )}
                      </p>
                    ) : null}
                    {channels.data && !channels.isError && releases.data?.length === 0 ? <p>No published Orbis releases.</p> : null}
                  </div>
                </div>
                <div className="desktop-updates-artwork" data-brand="orbis" aria-hidden="true">
                  <OrbisLogo size={80} plain />
                </div>
              </div>
              {latest?.priority === 'critical' && canPlan ? (
                <div className="desktop-critical-update" role="note" aria-label="Critical update">
                  <IconAlertTriangle size={22} aria-hidden="true" />
                  <div>
                    <strong>Critical update</strong>
                    <p>This release includes security fixes. Review the release notes and install the update.</p>
                  </div>
                </div>
              ) : null}
              {user?.operator !== true ? <p className="desktop-update-note">Sign in with an administrator account to update Orbis.</p> : null}
              {user?.operator === true && host.isPending ? <p className="desktop-update-note">Checking the local host service…</p> : null}
              {host.isError ? (
                <output className="desktop-update-note">{restarting ? watch.message : 'Waiting for the update service to respond.'}</output>
              ) : null}
              {host.data && !host.data.available ? (
                <p className="desktop-update-note">
                  {restarting ? watch.message : host.data.reason || 'Host service disconnected. Connect it before updating Orbis.'}
                </p>
              ) : null}
              {host.data?.available && !host.data.enrolled ? (
                <p className="desktop-update-note">This installation is not enrolled for host updates.</p>
              ) : null}
              {host.data?.available && host.data.enrolled && !host.data.imageMatches ? (
                <p className="desktop-update-note" role="alert">
                  The installed Orbis image differs from the one registered with the host service. Resolve the mismatch before updating.
                </p>
              ) : null}
              {job && job.state !== 'complete' && !initialisingCore && !showWatch ? (
                <section className={`desktop-update-job ${jobBusy ? 'is-busy' : ''}`} aria-label="Orbis update status" aria-live="polite">
                  <strong>{job.state === 'running' ? 'Installing Orbis' : job.state === 'recovering' ? 'Recovering Orbis' : 'Last update'}</strong>
                  <span>{job.message || corePhase || (jobBusy ? 'The page will reload automatically when the server is ready.' : job.state)}</span>
                  {jobBusy && job.download && (job.phase === 'downloading' || (job.phase === 'installing' && job.download.phase === 'extracting')) ? (
                    <UpdateDownloadProgress value={job.download} />
                  ) : null}
                  {job.state === 'interrupted' ? (
                    <button type="button" disabled={recover.isPending} onClick={() => recover.mutate(job.id)}>
                      {recover.isPending
                        ? 'Starting recovery…'
                        : job.backupPolicy === 'none'
                          ? 'Recover interrupted update'
                          : 'Restore previous release'}
                    </button>
                  ) : null}
                </section>
              ) : null}
              {showWatch ? (
                <section className="desktop-update-job is-busy" aria-label="Orbis update status" aria-live="polite">
                  <strong>{coreUpdateTitle(showWatch.phase, showWatch.operation)}</strong>
                  <span>{showWatch.message}</span>
                </section>
              ) : null}
              <div className="core-install-card" ref={section === 'system' ? install?.setSlot : undefined}>
                {!showWatch && initialisingCore ? (
                  <section aria-label="Orbis update status" aria-live="polite">
                    {(checkingCore || reviewing) && transfer ? (
                      <UpdateDownloadProgress value={transfer} verified={reviewing} />
                    ) : (
                      <strong>{reviewing ? 'Ready to install' : checkingCore ? 'Checking release…' : 'Suspending Orbis'}</strong>
                    )}
                  </section>
                ) : null}
              </div>
              {lastCoreUpdate?.status === 'error' && !initialisingCore && !activeWatch && !jobBusy ? (
                <p className="desktop-update-note" role="alert">
                  Orbis is checking whether the update started. Check the update status before retrying.
                </p>
              ) : null}
              {recover.isError ? (
                <p className="desktop-update-note" role="alert">
                  Check the latest recovery status in Settings under About.
                </p>
              ) : null}
            </section>

            {latest ? (
              <div className="desktop-updates-card desktop-updates-release">
                <OrbisReleaseNotes
                  latest={latest}
                  installed={build.data?.version}
                  channel={channels.data?.current}
                  compact
                  action={
                    <a href={latest.url} target="_blank" rel="noreferrer" className="desktop-release-source">
                      <IconBrandGithub size={17} aria-hidden="true" />
                      View release on GitHub
                    </a>
                  }
                />
                {latest.imageManifestUrl ? null : <p>No Orbis image manifest is attached to this release.</p>}
              </div>
            ) : null}
          </div>
          <section className="desktop-updates-card desktop-updates-host" aria-label="Operating system">
            <PackagePages
              available={user.operator && Boolean(packageInventory?.packageCount)}
              fullUpgrade={fullUpgrade}
              renderPackages={() => (
                <>
                  {systemPackages.data?.truncated ? <output>Showing the first 1,000 packages. Check the host for the complete list.</output> : null}
                  {fullUpgrade ? (
                    <p className="desktop-update-note">
                      This distribution requires a full upgrade. If the full set is unavailable, update it with the host package manager.
                    </p>
                  ) : readyPackageCount > 0 ? (
                    <p className="desktop-update-note">Clear a ready package to exclude it from this update.</p>
                  ) : null}
                  <div className="desktop-host-package-toolbar">
                    <label className="desktop-host-package-search">
                      <span>Filter package details</span>
                      <input
                        type="search"
                        placeholder="Name or repository"
                        value={packageSearch}
                        onChange={(event) => {
                          setPackageSearch(event.target.value);
                          setSelectedPackage(null);
                        }}
                      />
                    </label>
                    {!fullUpgrade && readyPackageCount > 0 ? (
                      <div className="desktop-host-package-selection">
                        <strong>
                          {selectedPackages.length} of {readyPackageCount} ready selected
                        </strong>
                        <div>
                          <button
                            type="button"
                            disabled={
                              matchingReadyPackages.length === 0 || (!matchingSelection && matchingSelectionExceedsLimit) || packageControlsBlocked
                            }
                            onClick={() => {
                              const names = matchingReadyPackages.map((item) => item.name);
                              setSelectedPackages(
                                matchingSelection
                                  ? selectedPackages.filter((name) => !names.includes(name))
                                  : [...new Set([...selectedPackages, ...names])],
                              );
                            }}
                          >
                            {matchingSelection
                              ? packageSearch
                                ? 'Clear matching'
                                : 'Clear selection'
                              : packageSearch
                                ? 'Select matching'
                                : 'Select all ready'}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                  {readyPackageCount > packageUpdateLimit ? (
                    <p className="desktop-update-note">
                      Up to {packageUpdateLimit} packages can be updated at a time. Remaining updates will be listed after installation.
                    </p>
                  ) : null}
                  <ul className="desktop-host-package-list" aria-label="Available host package updates">
                    {matchingPackages.map((item) => (
                      <li className="desktop-host-package" key={item.name}>
                        <label className="desktop-host-package-title">
                          <input
                            type="checkbox"
                            aria-label={`Select ${item.name} for update`}
                            checked={selectedNames.has(item.name)}
                            disabled={
                              fullUpgrade ||
                              !readinessKnown ||
                              item.ready !== true ||
                              packageControlsBlocked ||
                              (!selectedNames.has(item.name) && selectedPackages.length >= packageUpdateLimit)
                            }
                            onChange={(event) => {
                              setSelectedPackages(
                                event.target.checked ? [...selectedPackages, item.name] : selectedPackages.filter((name) => name !== item.name),
                              );
                            }}
                          />
                          <strong>
                            {[...item.name.matchAll(/[^:-]*[:-]|[^:-]+$/g)].map((part) => (
                              <Fragment key={part.index}>
                                <WrapWords text={part[0]} />
                                <wbr />
                              </Fragment>
                            ))}
                          </strong>
                          {item.security ? <span>Security</span> : null}
                          {readinessKnown && !item.ready ? <span>Deferred</span> : null}
                        </label>
                        <p className="desktop-host-package-versions">
                          <code>{item.installedVersion}</code>
                          <span aria-hidden="true">→</span>
                          <code>{item.candidateVersion}</code>
                        </p>
                        <small>{packageSources(item.sources)}</small>
                        <div className="desktop-host-package-foot">
                          <span>{packageSize(item.downloadBytes)}</span>
                          <button
                            type="button"
                            aria-pressed={selectedPackage === item.name}
                            onClick={() => setSelectedPackage(selectedPackage === item.name ? null : item.name)}
                          >
                            {selectedPackage === item.name ? 'Hide changes' : 'View changes'}
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                  {matchingPackages.length === 0 ? <p>No packages match that search.</p> : null}
                  {selectedPackage ? (
                    <section className="desktop-host-changelog" aria-label={`${selectedPackage} changelog`}>
                      <div>
                        <strong>{selectedPackage} changelog</strong>
                        <button type="button" onClick={() => setSelectedPackage(null)} aria-label="Close package changelog">
                          Close
                        </button>
                      </div>
                      {packageChangelog.isPending ? <p>Reading the distribution changelog…</p> : null}
                      {packageChangelog.isError ? <p role="alert">The distribution changelog could not be read.</p> : null}
                      {packageChangelog.data?.available ? (
                        <>
                          <p>
                            {packageChangelog.data.source} · candidate {packageChangelog.data.candidateVersion}
                            {packageChangelog.data.truncated ? ' · Showing the first part' : ''}
                          </p>
                          <textarea
                            className="desktop-host-changelog-body"
                            aria-label="Distribution changelog text"
                            readOnly
                            spellCheck={false}
                            value={packageChangelog.data.body}
                          />
                        </>
                      ) : null}
                      {packageChangelog.data && !packageChangelog.data.available ? (
                        <p>{packageChangelog.data.reason || 'No distribution changelog available.'}</p>
                      ) : null}
                    </section>
                  ) : null}
                </>
              )}
              renderOverview={(details) => (
                <>
                  <div className="desktop-updates-product">
                    <OperatingSystemArtwork name={osName} />
                    <div className="desktop-updates-card-head desktop-updates-product-head">
                      <h2 id={`${tabsId}-os-title`}>Operating system</h2>
                      {osName ? <p>{osName}</p> : null}
                    </div>
                    <div className="desktop-updates-product-content">
                      <div className="desktop-update-summary">
                        {needsTools ? (
                          <div className="os-setup" id={`${tabsId}-setup-tools`}>
                            <h3>Enable system updates</h3>
                            <p>Install {setupPackages?.join(', ')} and their dependencies.</p>
                          </div>
                        ) : null}
                        {user.operator && !packageStatusUnavailable && systemPackages.data?.available ? (
                          <div aria-live="polite">
                            <p>
                              <strong>
                                {readinessKnown
                                  ? readyPackageCount > 0
                                    ? `${readyPackageCount} update${readyPackageCount === 1 ? '' : 's'} ready`
                                    : deferredPackageCount
                                      ? 'Updates deferred'
                                      : 'Up to date'
                                  : 'Package readiness unavailable'}
                              </strong>
                              {readyPackageCount > 0 && (deferredPackageCount > 0 || selectedPackages.length !== readyPackageCount)
                                ? ` · ${selectedPackages.length} selected`
                                : null}
                              {readyPackageCount > packageUpdateLimit ? ` · Up to ${packageUpdateLimit} per update` : null}
                            </p>
                            {(systemPackages.data.packageCount ?? 0) > 0 && (!readinessKnown || deferredPackageCount > 0) ? (
                              <p>
                                {systemPackages.data.packageCount} available
                                {readinessKnown && deferredPackageCount ? ` · ${deferredPackageCount} deferred by ${manager}` : ''}
                              </p>
                            ) : null}
                            {readinessKnown ? null : (
                              <p>
                                {systemPackages.data.readiness === undefined
                                  ? 'Update the system service to check which packages are ready.'
                                  : `${manager} could not confirm which packages are ready. Check for updates to try again.`}
                              </p>
                            )}
                          </div>
                        ) : null}
                      </div>
                      {user.operator && packageInventory?.checkedAt ? (
                        <p className="desktop-os-check-status">
                          Last checked{' '}
                          <time dateTime={packageInventory.checkedAt}>
                            {new Date(packageInventory.checkedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                          </time>
                        </p>
                      ) : null}
                    </div>
                    <div className="os-actions">
                      {details}
                      <UpdateDownloadButton
                        available={user.operator && (readyPackageCount > 0 || needsTools || installingSystem)}
                        busy={installingSystem}
                        aria-label={
                          needsTools
                            ? installingSystem
                              ? 'Installing update tools'
                              : 'Enable system updates'
                            : installPackages.isPending
                              ? packageRequestStage === 'checking'
                                ? 'Checking updates'
                                : 'Starting update'
                              : installingSystem
                                ? 'Updating system'
                                : 'Update system'
                        }
                        ref={packageButton}
                        aria-haspopup={needsTools ? undefined : 'dialog'}
                        aria-expanded={needsTools ? undefined : confirmPackages}
                        aria-describedby={needsTools ? `${tabsId}-setup-tools` : undefined}
                        disabled={packageButtonDisabled}
                        onClick={() => (needsTools ? installPackages.mutate('setup') : setConfirmPackages(true))}
                      />
                    </div>
                  </div>
                  {user.operator && packageRestartRequired(systemPackages.data, restart) ? (
                    <div className="desktop-update-actions desktop-host-update-actions">
                      <span>Restart to finish installing updates</span>
                      <button
                        type="button"
                        className="desktop-update-action"
                        aria-haspopup="dialog"
                        aria-expanded={Boolean(restartPlan)}
                        aria-describedby={missingHostFeatures.length ? `${tabsId}-host-help` : undefined}
                        disabled={
                          !restart?.available ||
                          restartError ||
                          reviewRestart.isPending ||
                          applyRestart.isPending ||
                          restart.job?.state === 'restarting' ||
                          packageControlsBlocked ||
                          coreWatchIsActive(watch)
                        }
                        onClick={(event) => {
                          systemActionFocus.current = document.activeElement === event.currentTarget ? event.currentTarget : null;
                          restartReviewButton.current = event.currentTarget;
                          reviewRestart.mutate();
                        }}
                      >
                        <IconPower size={17} aria-hidden="true" />
                        {reviewRestart.isPending ? 'Checking…' : 'Restart'}
                      </button>
                    </div>
                  ) : null}

                  <Dialog
                    open={confirmPackages && !scanning && !packageButtonDisabled && !needsTools && readyPackageCount > 0}
                    onOpenChange={setConfirmPackages}
                  >
                    <AnchoredDialogContent action expand={false} anchor={packageButton}>
                      <DialogHeader>
                        <DialogTitle>
                          Install {selectedPackages.length} {selectedPackages.length === 1 ? 'update' : 'updates'}?
                        </DialogTitle>
                      </DialogHeader>
                      <DialogDescription>
                        Services may restart. You choose when to reboot. Package changes can’t be undone automatically.
                      </DialogDescription>
                      <ActionConfirmationChoices
                        cancelLabel="Cancel"
                        confirmLabel="Install updates"
                        onCancel={() => setConfirmPackages(false)}
                        onConfirm={() => {
                          setConfirmPackages(false);
                          if (!packageButtonDisabled) installPackages.mutate([...selectedPackages]);
                        }}
                      />
                    </AnchoredDialogContent>
                  </Dialog>
                  <Dialog
                    open={Boolean(packageReview)}
                    onOpenChange={(open) => {
                      if (!open) installPackages.reset();
                    }}
                  >
                    <DialogContent hideClose className="desktop-update-review-dialog">
                      <DialogHeader>
                        <DialogTitle>Include required packages?</DialogTitle>
                        <DialogDescription>
                          The system needs these additional changes for your {packageReview?.selectedCount} selected updates.
                        </DialogDescription>
                      </DialogHeader>
                      <div className="modal-body">
                        {packageReviewExpired ? <output>Review expired. Check for updates again.</output> : null}
                        <ul className="package-extras">
                          {packageReview?.extras.map((item) => (
                            <li key={item.name}>
                              {item.action === 'install' ? 'Install' : 'Upgrade'} <strong>{item.name}</strong> · {item.candidateVersion}
                            </li>
                          ))}
                        </ul>
                      </div>
                      <ActionConfirmationChoices
                        cancelLabel="Cancel"
                        confirmLabel="Include and update"
                        onCancel={() => installPackages.reset()}
                        disabled={packageReviewExpired || packageUpdateBlocked || coreWatchIsActive(watch)}
                        onConfirm={() => {
                          if (packageReview) installPackages.mutate(packageReview);
                        }}
                      />
                    </DialogContent>
                  </Dialog>
                  {refreshPackages.isError ? <UpdateRequestError error={refreshPackages.error} /> : null}
                  {installPackages.isError ? <UpdateRequestError error={installPackages.error} /> : null}
                  {user.operator && restart?.available === false && !missingHostFeatures.length && !packageStatusUnavailable ? (
                    <p className="desktop-update-note">{restart.reason}</p>
                  ) : null}
                  {restartError && !packageStatusUnavailable ? (
                    <p role="alert">Restart status could not be checked. Reconnecting to the server.</p>
                  ) : null}
                  {restart?.job?.state === 'failed' ? <p role="alert">Restart didn’t start. Try again when the server reconnects.</p> : null}
                  {reviewRestart.isError || applyRestart.isError ? (
                    <p role="alert">Restart could not be started. Check the server status before trying again.</p>
                  ) : null}
                  <Dialog
                    modal={false}
                    open={Boolean(restartPlan)}
                    onOpenChange={(open) => {
                      if (!open && !applyRestart.isPending) closeRestartReview();
                    }}
                  >
                    <AnchoredDialogContent
                      action
                      anchor={restartReviewButton}
                      expand={false}
                      data-action-tint="warning"
                      closeDisabled={applyRestart.isPending}
                    >
                      <DialogHeader>
                        <DialogTitle>Restart this server?</DialogTitle>
                      </DialogHeader>
                      <DialogDescription>Apps go offline until the server is ready</DialogDescription>
                      {restartReviewExpired || reviewRestart.isError || applyRestart.isError ? (
                        <div className="modal-body">
                          {restartReviewExpired ? <output>Restart details expired. Reopen this review to continue.</output> : null}
                          {reviewRestart.isError || applyRestart.isError ? (
                            <p role="alert">Restart could not be started. Check the server status before trying again.</p>
                          ) : null}
                        </div>
                      ) : null}
                      <ActionConfirmationChoices
                        cancelLabel="Cancel"
                        confirmLabel={applyRestart.isPending ? 'Restarting…' : reviewRestart.isPending ? 'Checking…' : 'Restart'}
                        pending={applyRestart.isPending || reviewRestart.isPending}
                        disabled={!restartPlan}
                        cancelDisabled={applyRestart.isPending}
                        onCancel={closeRestartReview}
                        onConfirm={() => {
                          if (!restartPlan) return;
                          if (restartReviewExpired || reviewRestart.isError || applyRestart.isError || restartPlan.expiresAt * 1000 <= Date.now()) {
                            applyRestart.reset();
                            reviewRestart.mutate();
                          } else applyRestart.mutate(restartPlan.planId);
                        }}
                      />
                    </AnchoredDialogContent>
                  </Dialog>
                  {user?.operator !== true ? <p>Host package details require an operator account.</p> : null}
                  {user?.operator === true && systemPackages.isPending ? <p>Reading the host package cache…</p> : null}
                  {needsTools && !packageJob.isError ? null : externalPackages && !packageJob.isError && systemPackages.data?.available === false ? (
                    <p className="desktop-update-note">{systemPackages.data.reason || 'Manage operating system updates on the host.'}</p>
                  ) : packageStatusUnavailable ? (
                    <div className="desktop-host-package-error" role="alert">
                      <p>Orbis couldn’t check system updates. Use Check for updates to try again.</p>
                    </div>
                  ) : null}
                  {packageJobNeedsInspection ? (
                    <p role="alert" className="desktop-update-note">
                      Installation paused. Review the last update before trying again.
                    </p>
                  ) : null}
                  {failedRefresh ? (
                    <output className="desktop-update-note">
                      Use Check for updates to refresh the package list. Your installed packages are unchanged.
                    </output>
                  ) : null}
                  {latestPackageJob && latestPackageJob.kind !== 'refresh' ? (
                    <div className="desktop-os-operation">
                      <SystemUpdateProgress job={latestPackageJob} />
                    </div>
                  ) : null}
                </>
              )}
            />
          </section>
          <SentinelStatus active={visible && section === 'system'} operator={user?.operator === true} updateProgress={sentinelProgress}>
            {user.operator ? (
              <div id={`${tabsId}-host-help`} className="desktop-sentinel-connection">
                <h3>System connection</h3>
                {host.isPending ? <output>Checking connection…</output> : null}
                {host.isError ? <p role="alert">{restarting ? watch.message : 'Waiting for the system service to respond.'}</p> : null}
                {!host.isError && host.data ? (
                  host.data.available ? (
                    missingHostFeatures.length ? (
                      <>
                        <p>
                          <strong>System service update needed</strong>
                        </p>
                        <p>Update the system service to enable {missingHostFeatures.join(' and ')}.</p>
                        <a
                          className="desktop-update-action secondary"
                          href="https://github.com/twentylines/orbis/blob/main/HOST-SERVICE.md#upgrade-an-installed-helper"
                          target="_blank"
                          rel="noreferrer"
                        >
                          View setup guide
                        </a>
                      </>
                    ) : (
                      <p>
                        <strong>Connected</strong>
                      </p>
                    )
                  ) : (
                    <p>{restarting ? watch.message : host.data.reason || 'System service disconnected.'}</p>
                  )
                ) : null}
              </div>
            ) : null}
          </SentinelStatus>
        </div>
      </div>
    </div>
  );
}
