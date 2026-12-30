import { awayWord } from '@/desktop/server-state';
import { WorkProgress } from '@/components/progress-number/work-progress';
import { usePreloadedMarkdown } from '@/components/markdown/late-markdown';
import { RecoveryProgressBar } from '@/components/recovery-progress/recovery-progress';
import { AnimatePresence, motion } from 'framer-motion';
import { OrbisMotionConfig } from '@/desktop/motion-config';
import { PackagePages } from './package-pages';
import { UpdateDownloadButton } from './update-download-button';
import { hostPackageInventoryOptions, type HostPackage } from '@/desktop/host-package-inventory';
import { updateRequestRejected } from '@/desktop/core-update-request';
import { hostRequest, type ReleaseCompatibility } from '@/desktop/core-update-api';
import { useInstallReview } from './core-install-notice';
import { useCoreDownload } from './use-core-download';
import { updateSections, type UpdateSection } from './update-sections';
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
import { useThemed } from '@/modules/themes/theme-box';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { OrbisReleaseNotes } from './orbis-release-notes';
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogSection } from '@/components/ui/Dialog/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { useAppContext } from '@/context/app-context';
import {
  IconAlertTriangle,
  IconBrandGithub,
  IconNotes,
  IconPackage,
  IconPower,
  IconServerCog,
  IconSettings,
  IconShieldCheck,
  IconVersions,
} from '@tabler/icons-react';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { useWindowVisible } from '@/desktop/window-visibility';
import toast from 'react-hot-toast';
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import '@/modules/app/components/app-form-confirm.css';
import './updates.css';
import { ChosenServer, serverParam, useCluster } from '@/desktop/cluster';
import { useDesktopDisplay } from '@/desktop/preferences';
import { pullAppStores } from '@/api-client';
import { checkPairedServers } from './check-servers';
import { PairedPackageReview, PairedSystemCard, rememberedSystem, usePairedSystems, usePairedSystemWork } from './paired-systems';
import {
  PairedAppUpdateRow,
  PairedOrbisCard,
  uncheckedRelease,
  updatable,
  usePairedUpdates,
  useUpdatePairedApps,
  useUpdatePairedOrbis,
} from './paired-updates';
import { type ServerUpdates, ThemedServerList, UpdateServers, updatesOf } from './update-servers';
import { UpdateQuestion, waitsToo } from './update-question';
import { UpdateAllButton } from '@/modules/app/components/update-all-button/update-all-button';
import { UpdateTerminal } from './update-terminal';
import { SystemUpdateActivity, SystemUpdateProgress, UpdateRequestError } from './system-update-progress';
import { UpdateCheckButton } from './update-check-button';
import { useCompatibilityResult } from './use-compatibility-result';
import { useHostUpdateWatch, serverRestartQueryKey, type PackageUpdateStatus, type ServerRestartStatus } from '@/desktop/host-update-watch';
import { coreUpdatePhaseMessage, coreUpdateTitle, coreWatchIsActive } from '@/desktop/core-update-state';
import { orbisReleaseErrorMessage, orbisReleasesOptions } from '@/desktop/orbis-release';
import { useReviewExpired } from '@/desktop/use-review-expired';
import { useDockSections } from '@/desktop/dock-sections';
import type { PageModule } from '@/desktop/page-modules';
import { ShownModules, showsModule, useShownModules } from '@/desktop/shown-modules';
import { releaseChannelErrorMessage } from '@/desktop/release-channels';
import { formatOrbisVersion, orbisName } from '@/desktop/orbis-version';
import { orbisBuildNumber } from '@runtipi/common/schemas/orbis-release-channel';
import { SentinelStatus } from './sentinel-status';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { useTasks } from '@/desktop/tasks';
import { appUpdateMutationKey } from '@/modules/app/components/app-update-review/use-app-update';
import { ThemeUpdateRow, useThemeUpdates } from '@/modules/themes/library/theme-update-row';
import { checkThemeUpdates } from '@/modules/themes/library/themes-api';
import { ApplicationUpdateRow, applicationUpdateActivity, applicationUpdateStatus } from './application-update-row';
import { isAppUpdateAvailable } from './app-update-available';
import { OperatingSystemArtwork } from './operating-system-artwork';

type HostPackageChangelog = {
  name: string;
  candidateVersion: string;
  available: boolean;
  source: string;
  body?: string;
  truncated?: boolean;
  reason?: string;
};

function packageSize(bytes: number | null): string {
  if (bytes === null) return 'Download size unavailable';
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / 1_000_000)} MB download`;
}

function packageSources(sources: HostPackage['sources']): string {
  const labels = sources.map((source) => [source.origin, source.archive].filter(Boolean).join(' · ')).filter(Boolean);
  return [...new Set(labels)].join(', ') || 'Repository unavailable';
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

export default function Updates() {
  return (
    <ChosenServer>
      <UpdatesPage />
    </ChosenServer>
  );
}

function UpdatesPage() {
  usePreloadedMarkdown();
  const tabsId = useId();
  const location = useLocation();
  const navigate = useNavigate();
  const [section, setSection] = useState<'system' | 'apps'>(() =>
    new URLSearchParams(location.search).get('section') === 'apps' ? 'apps' : 'system',
  );
  const requested = new URLSearchParams(location.search).get('section');
  const shown = useShownModules('updates', requested);
  const themed = useThemed();
  const inView = (id: UpdateSection) => (shown ? showsModule(shown, id) : (id === 'apps') === (section === 'apps'));
  const scope = shown ? requested : section;
  useDockSections(
    shown
      ? null
      : {
          path: '/updates',
          label: 'Updates',
          items: [
            { id: 'system', label: 'System' },
            { id: 'apps', label: 'Applications' },
          ],
          current: section,
          choose: (id) => setSection(id === 'apps' ? 'apps' : 'system'),
        },
  );
  const install = useInstallReview();
  const transfer = install?.transfer;
  // Another server is no new visit of the page.
  const entry = (location.state as { entry?: string } | null)?.entry ?? location.key;
  const lastEntry = useRef(entry);
  const checkedEntry = useRef<string | null>(null);
  const visible = useWindowVisible();
  const { user } = useAppContext();
  const { watch, restart, restartError, offer } = useHostUpdateWatch();
  if (!offer) throw new Error('HostUpdateProvider is missing');
  const { host, build, channels, releases, latest, orbisUpdateAvailable, eligibility, releaseEligible, canPlan, packageJob } = offer;
  const queryClient = useQueryClient();
  const restarting = coreWatchIsActive(watch) && watch?.phase === 'starting';
  const [restartPlan, setRestartPlan] = useState<{ planId: string; expiresAt: number; rebootRequired: boolean } | null>(null);
  const restartReviewIntent = useRef(0);
  const restartReviewButton = useRef<HTMLButtonElement>(null);
  const [confirmPackages, setConfirmPackages] = useState(false);
  const [closingConfirmation, setClosingConfirmation] = useState(false);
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
  const [animateCheck, setAnimateCheck] = useState<'check' | 'back' | false>(false);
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
          message: 'Orbis will reopen automatically.',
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
    ...hostPackageInventoryOptions(),
    enabled: visible && user?.operator === true,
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
  const selectedCount = fullUpgrade ? readyPackageCount : selectedPackages.length;
  const selectedNames = useMemo(() => new Set(selectedPackages), [selectedPackages]);
  const [packageRequestStage, setPackageRequestStage] = useState<'checking' | 'starting'>('checking');
  const lastReviewScope = useRef({ scope, entry });
  useLayoutEffect(() => {
    const previous = lastReviewScope.current;
    if (previous.scope !== scope || previous.entry !== entry) {
      lastReviewScope.current = { scope, entry };
      setRestartPlan(null);
      setConfirmPackages(false);
    }
    return () => {
      restartReviewIntent.current += 1;
    };
  }, [scope, entry]);
  const lastRefreshedCoreJob = useRef<string | null>(null);
  const lastRefreshedPackageJob = useRef<string | null>(null);
  const apps = useQuery({
    ...getInstalledAppsOptions(),
    enabled: visible,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });
  const lastCoreReview = useCompatibilityResult<ReleaseCompatibility>('update', user.id, build.data?.version ?? '');
  const checkingCore = lastCoreReview?.status === 'pending';
  const appsInView = inView('apps');
  const systemInView = inView('system');
  const appTasks = useTasks(appsInView);
  const appTasksUnresolved = appsInView && !appTasks.data;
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
  const themeUpdates = useThemeUpdates();
  const available = appRows.filter(({ item, status }) => !status && isAppUpdateAvailable(item));
  const cluster = useCluster();
  const here = useDesktopDisplay().preferences.serverName;
  const [seen, setSeen] = useState({ id: cluster.selectedId, switched: false });
  if (seen.id !== cluster.selectedId) setSeen({ id: cluster.selectedId, switched: seen.switched || seen.id !== '' });
  const paired = usePairedUpdates();
  const pairedSystems = usePairedSystems(paired);
  const systemWork = usePairedSystemWork();
  const updatePairedOrbis = useUpdatePairedOrbis();
  const updatePairedApps = useUpdatePairedApps();
  const orbisButton = useRef<HTMLButtonElement>(null);
  const [askOrbis, setAskOrbis] = useState(false);
  /** The chosen server, when it is not this one. */
  const other = paired.orbis.find(({ server }) => server.id === cluster.selectedId);
  const otherId = other?.server.id;
  /** While it updates or is away there is nothing to choose on its page. */
  const quietOther = !themed && other && (other.state.kind === 'updating' || awayWord(other.state)) ? other : undefined;
  const quietId = quietOther?.server.id;
  const wasQuiet = useRef(quietId);
  useLayoutEffect(() => {
    if (wasQuiet.current && !quietId) setAnimateCheck('back');
    wasQuiet.current = quietId;
  }, [quietId]);
  const otherSystem = pairedSystems.find(({ server }) => server.id === otherId);
  const waitingApps = paired.apps.filter(({ item, single }) => single && updatable(item));
  const copiesOf = (urn: string, except?: string) => waitingApps.filter(({ server, item }) => item.info.urn === urn && server.id !== except);
  const localUrns = new Set(available.map(({ item }) => item.info.urn));
  const otherApps = paired.apps.filter(({ server }) => server.id === otherId);
  const buildWarning =
    latest?.installedStatus === 'critical'
      ? 'Critical vulnerability'
      : latest?.installedStatus === 'deprecated'
        ? 'Deprecated build'
        : latest?.priority === 'critical' && orbisUpdateAvailable
          ? 'Critical update'
          : undefined;
  const hostUpdateBlocked = eligibility.data?.hostUpdateSupported === false;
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
    if (user?.operator === true) void systemPackages.refetch();
  }, [entry, apps.refetch, systemPackages.refetch, user?.operator]);
  useEffect(() => {
    if (!visible || checkedEntry.current === entry) return;
    checkedEntry.current = entry;
    void build.refetch({ cancelRefetch: false });
    if (channels.data && !channels.isError) void releases.refetch({ cancelRefetch: false });
  }, [entry, visible, build.refetch, channels.data, channels.isError, releases.refetch]);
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
    if (reviewRestart.isError && systemInView && document.activeElement === document.body && control.isConnected && !control.disabled) {
      control.focus();
    }
  }, [systemInView, reviewRestart.isPending, reviewRestart.isError]);
  const installPackages = useMutation({
    meta: { invalidates: false },
    mutationFn: (names: string[] | PackageReview | 'setup' | 'all') => {
      if (names === 'setup') return hostRequest<{ jobId: string; state: 'queued' }>('packages/setup', {});
      if (names === 'all') {
        if (!fullUpgrade || !readyPackageCount || deferredPackageCount) throw new Error('The package list changed and was refreshed. Try again.');
        return startPackageUpdate(
          { fullUpgradeCount: readyPackageCount, packages: systemPackages.data?.packages ?? [] },
          hostRequest,
          setPackageRequestStage,
        );
      }
      if (!Array.isArray(names)) {
        setPackageRequestStage('starting');
        return applyPackageUpdate(names, hostRequest);
      }
      const inventory = systemPackages.data?.packages ?? [];
      const requested = new Set(names);
      const selected = inventory.filter((item) => requested.has(item.name));
      if (systemPackages.data?.readiness !== 'available' || selected.length !== names.length || selected.some((item) => item.ready !== true))
        throw new Error('The package list changed and was refreshed. Try again.');
      return startPackageUpdate(selected, hostRequest, setPackageRequestStage);
    },
    retry: false,
    onSuccess: async (result, action) => {
      if ('extras' in result) return;
      await queryClient.cancelQueries({ queryKey: ['orbis-host-package-job'] });
      queryClient.setQueryData<PackageUpdateStatus>(['orbis-host-package-job'], {
        available: true,
        job: { id: result.jobId, state: result.state, kind: action === 'setup' ? 'setup' : undefined, createdAt: Date.now() / 1000 },
      });
      setSelectedPackages(null);
    },
    onError: () => void systemPackages.refetch(),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['orbis-host-package-job'] }),
  });
  const packageReview = installPackages.data && 'extras' in installPackages.data ? installPackages.data : null;
  const packageReviewExpired = useReviewExpired(packageReview ? packageReview.expiresAt * 1000 : undefined);
  const downloadCore = useCoreDownload();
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
  const closing = install?.closing;
  const initialisingCore = !closing && !activeWatch && !jobBusy && (checkingCore || reviewing || coreUpdatePending);
  const showWatch = !closing && activeWatch && (!jobBusy || job?.id !== activeWatch.id) ? activeWatch : null;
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
  const lastPackageUpdate = latestPackageJob?.kind === 'refresh' ? latestPackageJob.lastUpdate : latestPackageJob;
  const packageJobState = latestPackageJob?.state;
  const packageJobBusy = packageJobState === 'queued' || packageJobState === 'running';
  const setupPackages =
    user.operator && !systemPackages.isError && systemPackages.data?.available === false ? systemPackages.data.setupPackages : undefined;
  const needsTools = Boolean(setupPackages?.length);
  const systemJobActive = packageJobBusy && (!latestPackageJob?.kind || latestPackageJob.kind === 'setup');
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
  const osName = rememberedSystem('', systemPackages.data?.operatingSystem?.trim()) ?? '';
  const refreshSupported = host.data?.capabilities?.includes('packages.refresh.v1') === true;
  const externalPackages = host.data?.capabilities?.includes('packages.external.v1') === true;
  const osChecking = refreshPackages.isPending || (packageJobBusy && latestPackageJob?.kind === 'refresh');
  // Only the first lookup needs a loading view. Keep cached results and active jobs visible.
  const discoveringRelease =
    inView('orbis') &&
    (channels.isLoading || releases.isLoading) &&
    !activeWatch &&
    !initialisingCore &&
    !jobBusy &&
    job?.state !== 'interrupted' &&
    !systemJobActive &&
    !installPackages.isPending;
  const scanning = checking || discoveringRelease || (osChecking && !packageJob.isError);
  useEffect(() => {
    if (scanning) setAnimateCheck('check');
  }, [scanning]);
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
      onChecking: setChecking,
      checkOrbis: () =>
        Promise.allSettled([
          checkRelease(),
          build.refetch(),
          host.refetch(),
          // The new list of a store shows which apps can be updated. Without a connection the known list stays.
          (user.operator ? pullAppStores().catch(() => undefined) : Promise.resolve()).then(() => apps.refetch()),
          checkThemeUpdates(queryClient),
          queryClient.invalidateQueries({ queryKey: ['orbis-sentinel-status'] }),
          checkPairedServers(queryClient, cluster.refetch, user.operator === true),
          ...(appsInView ? [appTasks.refetch()] : []),
        ]),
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
    (!needsTools && (!selectedCount || (fullUpgrade && deferredPackageCount > 0))) ||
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

  const canUpdateHere = canPlan && !checkingCore && !coreUpdatePending && !reviewing;
  const waitingOrbis = paired.orbis.filter(({ ready }) => ready);
  const updateOrbisHere = () => {
    if (other) cluster.select?.(cluster.data?.localId ?? '');
    downloadCore();
  };
  const updateOrbisEverywhere = () => updatePairedOrbis.mutate({ chosen: waitingOrbis, after: canUpdateHere ? updateOrbisHere : undefined });

  const canInstallHere = !packageButtonDisabled && !needsTools && readyPackageCount > 0;
  const waitingSystems = pairedSystems.filter(({ ready }) => ready);
  const installHere = () =>
    installPackages.mutate(fullUpgrade ? 'all' : [...selectedPackages], {
      onError: (error) => {
        if (other) toast.error(`${here}: ${error.message}`, { duration: 8000 });
      },
    });
  const installEverywhere = (button: HTMLElement | null) => {
    systemWork.start('update', waitingSystems, button);
    if (canInstallHere) installHere();
  };

  const localUpdates: ServerUpdates = {
    id: cluster.data?.localId ?? '',
    name: here,
    os: osName || undefined,
    state: jobBusy || activeWatch || systemJobActive || activeUpdates.size ? 'updating' : 'online',
    failed: job?.state === 'interrupted' || packageJobNeedsInspection,
    orbis: Number(Boolean(orbisUpdateAvailable && canPlan)),
    system: readyPackageCount,
    apps: available.length,
    themes: themeUpdates.length,
    unchecked: failedRefresh || releases.isError,
    checkedAt: failedRefresh ? undefined : packageInventory?.checkedAt,
  };
  const updatesByServer = new Map<string, ServerUpdates>([
    [localUpdates.id, localUpdates],
    ...paired.orbis.map(({ server, state, ready, problem, way }, index): [string, ServerUpdates] => {
      const system = pairedSystems[index];
      const own = paired.apps.filter((entry) => entry.server.id === server.id);
      const working = system?.busy && !system.checking;
      const updating = working || own.some(({ item }) => item.app.status === 'updating');
      return [
        server.id,
        {
          id: server.id,
          name: server.name,
          os: system?.os,
          state: state.kind !== 'online' ? state.kind : updating ? 'updating' : system?.checking ? 'checking' : 'online',
          label: state.kind !== 'online' ? state.label : working ? system.text : undefined,
          way,
          failed: Boolean(problem?.startsWith('The last update') || system?.failed),
          orbis: Number(ready),
          system: system?.count ?? 0,
          apps: own.filter(({ item }) => updatable(item)).length,
          themes: 0,
          unchecked: system?.unchecked || problem === uncheckedRelease,
          checkedAt: system?.checkedAt,
        },
      ];
    }),
  ]);
  const serverUpdates = (paired.servers.length ? (cluster.data?.servers ?? []) : []).flatMap(({ id }) => updatesByServer.get(id) ?? []);
  const shownUpdates = (otherId && updatesByServer.get(otherId)) || localUpdates;
  const count = shownUpdates.apps + shownUpdates.themes;
  const appServers = [
    ...(available.length ? [{ id: localUpdates.id, name: here, local: true }] : []),
    ...paired.servers.filter(({ id }) => paired.apps.some(({ server, item }) => server.id === id && item.app.status !== 'updating')),
  ];
  const appServer = appServers.find(({ id }) => id === shownUpdates.id);

  const packageReviewDialog = (
    <Dialog
      open={Boolean(packageReview) && !closingConfirmation}
      onOpenChange={(open) => {
        if (!open) installPackages.reset();
      }}
    >
      <AnchoredDialogContent action alignChoices size="md" anchor={other ? systemWork.anchor : packageButton} className="app-form-confirm">
        <DialogHeader>
          <DialogTitle>Include required packages?</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          {other ? `${here}: ` : ''}
          {packageReviewExpired
            ? 'This review expired'
            : `Needed for ${packageReview?.selectedCount} selected ${packageReview?.selectedCount === 1 ? 'update' : 'updates'}.`}
        </DialogDescription>
        <ActionConfirmationChoices
          cancelLabel="Cancel"
          confirmLabel="Include and update"
          onCancel={() => installPackages.reset()}
          disabled={packageReviewExpired || packageUpdateBlocked || coreWatchIsActive(watch)}
          onConfirm={() => {
            if (packageReview) installPackages.mutate(packageReview);
          }}
        />
        <DialogSection className="app-form-fields">
          <ul part="list" className="package-extras">
            {packageReview?.extras.map((item) => (
              <li part="list.item" key={item.name}>
                <span part="list.item.label">
                  {item.action === 'install' ? 'Install' : 'Upgrade'} <strong>{item.name}</strong>
                </span>
                <code part="list.item.detail">{item.candidateVersion}</code>
              </li>
            ))}
          </ul>
        </DialogSection>
      </AnchoredDialogContent>
    </Dialog>
  );
  const notes = other ? (other.state.kind === 'online' ? other.release : undefined) : latest;
  const pieces: Record<UpdateSection, Pick<PageModule, 'Icon' | 'render'> & { available?: boolean }> = {
    apps: {
      Icon: IconPackage,
      render: () => (
        <section
          className="desktop-updates-card desktop-updates-apps"
          {...(shown
            ? { part: 'card', 'aria-label': 'Applications' }
            : {
                part: 'card tab.panel',
                id: `${tabsId}-apps-panel`,
                role: 'tabpanel',
                'aria-labelledby': `${tabsId}-apps-tab`,
                hidden: section !== 'apps',
              })}
          tabIndex={-1}
          data-dialog-focus-fallback
        >
          <div className="desktop-updates-card-head">
            <span className="desktop-updates-card-icon">
              <IconPackage size={20} aria-hidden="true" />
            </span>
            <div className="desktop-app-update-title">
              <h2 part="card.title">Applications</h2>
              {count > 0 ? <p>{count === 1 ? '1 update available' : `${count} updates available`}</p> : null}
            </div>
            <div className="desktop-update-actions">
              <Link part="button" className="desktop-update-action secondary" to="/apps">
                Manage applications
              </Link>
              {user.operator && !apps.isError && appServer ? (
                <UpdateAllButton server={appServer} others={appServers.filter((server) => server !== appServer)} />
              ) : null}
            </div>
          </div>
          {other && other.state.kind !== 'online' ? (
            <p part="status">{awayWord(other.state) ? `${other.server.name} is ${awayWord(other.state)}.` : `${other.state.label}…`}</p>
          ) : null}
          {!other && apps.isPending ? (
            <p part="status" data-status="busy">
              Checking installed applications…
            </p>
          ) : null}
          {!other && apps.isError ? (
            <p part="notice" data-level="error" role="alert">
              Application updates could not be checked
            </p>
          ) : null}
          {!other && appTasksUnresolved && appTasks.isError ? (
            <div part="notice" data-level="error" role="alert">
              <p part="notice.text">Application update activity could not be checked.</p>
              <button part="button" type="button" className="desktop-update-action secondary" onClick={() => void appTasks.refetch()}>
                Retry
              </button>
            </div>
          ) : null}
          {!other && appTasksUnresolved && !appTasks.isError && !apps.isPending ? (
            <p part="status" data-status="busy">
              Checking application update activity…
            </p>
          ) : null}
          {(
            other
              ? other.state.kind === 'online' && !otherApps.length
              : !appTasksUnresolved && !apps.isError && apps.data && appRows.length + themeUpdates.length === 0
          ) ? (
            <p part="empty">Up to date</p>
          ) : null}
          <ul part="list" className="desktop-updates-app-list">
            <AnimatePresence initial={false}>
              {other
                ? otherApps.map((row) => (
                    <PairedAppUpdateRow
                      key={`${row.server.id}/${row.item.info.urn}`}
                      {...row}
                      others={copiesOf(row.item.info.urn, row.server.id)}
                      here={localUrns.has(row.item.info.urn) ? here : undefined}
                    />
                  ))
                : appRows.map(({ item, status }) => {
                    const copies = copiesOf(item.info.urn);
                    return (
                      <ApplicationUpdateRow
                        key={item.info.urn}
                        item={item}
                        status={status}
                        operator={user.operator === true}
                        here={here}
                        elsewhere={
                          copies.length ? { names: copies.map(({ server }) => server.name), run: () => updatePairedApps.mutate(copies) } : undefined
                        }
                      />
                    );
                  })}
              {other ? null : themeUpdates.map((theme) => <ThemeUpdateRow key={`theme ${theme.id}`} theme={theme} />)}
            </AnimatePresence>
          </ul>
        </section>
      ),
    },
    orbis: {
      Icon: IconVersions,
      render: () =>
        other ? (
          <PairedOrbisCard
            key={`orbis ${otherId}`}
            entry={other}
            pending={updatePairedOrbis.isPending}
            elsewhere={
              waitingOrbis.length > 1 || canUpdateHere
                ? {
                    names: [...(canUpdateHere ? [here] : []), ...waitingOrbis.filter((entry) => entry !== other).map(({ server }) => server.name)],
                    run: updateOrbisEverywhere,
                  }
                : undefined
            }
            onUpdate={() => updatePairedOrbis.mutate({ chosen: [other] })}
            onRetry={() => void checkUpdates()}
          />
        ) : (
          <section part="card" className="desktop-updates-card desktop-updates-card-orbis" aria-labelledby={`${tabsId}-orbis-title`}>
            <div className="desktop-updates-product">
              <div className="desktop-updates-card-head desktop-updates-product-head">
                <h2 part="card.title" id={`${tabsId}-orbis-title`}>
                  Orbis
                </h2>
                {build.data && !build.isError ? (
                  <>
                    <p>
                      Installed <strong>{orbisName(build.data.version)}</strong>
                    </p>
                    {build.data.internalBuild ? <p className="desktop-build-number">Internal {build.data.internalBuild}</p> : null}
                    {orbisBuildNumber(build.data.version) ? <p className="desktop-build-number">{formatOrbisVersion(build.data.version)}</p> : null}
                  </>
                ) : null}
                {build.isPending ? (
                  <output part="status" data-status="busy">
                    Reading installed version…
                  </output>
                ) : null}
                {build.isError ? (
                  <p part="notice" data-level="error" role="alert">
                    The installed version could not be loaded.
                  </p>
                ) : null}
              </div>
              <div className="desktop-updates-product-content">
                {lastCoreReview?.status === 'error' ? (
                  <p part="notice" data-level="error" role="alert">
                    This release couldn’t be checked
                  </p>
                ) : null}
                <div className="desktop-update-summary">
                  <div aria-live="polite">
                    {latest ? (
                      <p>
                        {canPlan ? (
                          <>
                            Update available <strong>{orbisName(latest.tag)}</strong>
                          </>
                        ) : !buildWarning && !orbisUpdateAvailable && build.data?.version === latest.tag && !build.isError ? (
                          'Up to date'
                        ) : (
                          <>
                            Latest release <strong>{orbisName(latest.tag)}</strong>
                          </>
                        )}
                      </p>
                    ) : null}
                    {orbisUpdateAvailable && eligibility.isLoading ? (
                      <output part="status" data-status="busy">
                        Checking release compatibility…
                      </output>
                    ) : null}
                    {orbisUpdateAvailable && hostUpdateBlocked && !eligibility.isError ? (
                      <p>This release requires a supported Orbis Host updater.</p>
                    ) : null}
                    {orbisUpdateAvailable && eligibility.isError ? (
                      <p part="notice" data-level="error" role="alert">
                        This release couldn’t be checked
                      </p>
                    ) : null}
                  </div>
                  <UpdateDownloadButton
                    aria-label="Update"
                    aria-expanded={Boolean(reviewing)}
                    available={Boolean(latest && orbisUpdateAvailable && releaseEligible)}
                    busy={checkingCore || coreUpdatePending || jobBusy || Boolean(activeWatch)}
                    disabled={!canPlan || checkingCore || coreUpdatePending || reviewing}
                    ref={(button) => {
                      orbisButton.current = button;
                      if (inView('orbis')) install?.setButton(button);
                    }}
                    onClick={() => (waitingOrbis.length ? setAskOrbis(true) : downloadCore())}
                  />
                  <UpdateQuestion
                    open={askOrbis && waitingOrbis.length > 0 && canUpdateHere}
                    anchor={orbisButton}
                    title="Update Orbis"
                    text={`${waitsToo(waitingOrbis.map(({ server }) => server.name))} Apps keep running.`}
                    name={here}
                    elsewhere={{
                      names: waitingOrbis.map(({ server }) => server.name),
                      run: () => {
                        setAskOrbis(false);
                        updateOrbisEverywhere();
                      },
                    }}
                    confirmLabel="Update"
                    onClose={() => setAskOrbis(false)}
                    onConfirm={() => {
                      setAskOrbis(false);
                      downloadCore();
                    }}
                  />
                </div>
                <div className="desktop-orbis-release-state" aria-live="polite" aria-busy={channels.isFetching || releases.isFetching}>
                  {channels.isError ? (
                    <p part="notice" data-level="error" role="alert">
                      {releaseChannelErrorMessage(channels.error, 'Couldn’t check for updates')}
                    </p>
                  ) : null}
                  {channels.data && !channels.isError && releases.isError ? (
                    <p part="notice" data-level="error" role="alert">
                      {orbisReleaseErrorMessage(releases.error, 'Couldn’t check for updates')}
                    </p>
                  ) : null}
                  {channels.data && !channels.isError && releases.data?.length === 0 ? <p>No published Orbis releases.</p> : null}
                </div>
              </div>
              <div className="desktop-updates-artwork" data-brand="orbis" aria-hidden="true">
                <OrbisLogo size={80} plain />
              </div>
            </div>
            {buildWarning && !jobBusy && !activeWatch ? (
              <div part="notice" data-level="warning" className="desktop-critical-update" role="note" aria-label={buildWarning}>
                <IconAlertTriangle part="notice.icon" size={22} aria-hidden="true" />
                <div>
                  <strong part="notice.title">{buildWarning}</strong>
                  {latest?.installedStatus === 'critical' ? (
                    <p>This build has a critical vulnerability. Install a fixed release as soon as it is available.</p>
                  ) : null}
                  {latest?.installedStatus === 'deprecated' ? (
                    <p>
                      Updates may fail on this build. Back up your data before updating. If needed, use the{' '}
                      <a part="link" href="https://github.com/twentylines/orbis#install">
                        CLI installer
                      </a>
                      .
                    </p>
                  ) : null}
                  {latest?.priority === 'critical' && orbisUpdateAvailable ? <p>This release includes security fixes.</p> : null}
                </div>
              </div>
            ) : null}
            {user?.operator !== true ? (
              <p part="notice" className="desktop-update-note">
                Sign in with an administrator account to update Orbis.
              </p>
            ) : null}
            {user?.operator === true && host.isPending ? (
              <p part="notice" className="desktop-update-note">
                Connecting to Orbis Host…
              </p>
            ) : null}
            {host.isError ? (
              <output part="notice" className="desktop-update-note">
                {restarting ? watch.message : 'Connecting to Orbis Host…'}
              </output>
            ) : null}
            {host.data && !host.data.available ? (
              <p part="notice" className="desktop-update-note">
                {restarting ? watch.message : host.data.reason || 'Host service disconnected. Connect it before updating Orbis.'}
              </p>
            ) : null}
            {host.data?.available && !host.data.enrolled ? (
              <p part="notice" className="desktop-update-note">
                This installation is not enrolled for host updates.
              </p>
            ) : null}
            {host.data?.available && host.data.enrolled && !host.data.imageMatches ? (
              <p part="notice" data-level="error" className="desktop-update-note" role="alert">
                {host.data.imageState === 'unknown' ? (
                  'Orbis Host could not check the installed version. Updates continue once Docker answers.'
                ) : (
                  <>
                    The running dashboard is not the version that was installed. On the server, run <code part="code">orbis install</code> to repair
                    it before updating. Your data stays.
                  </>
                )}
              </p>
            ) : null}
            {!closing && job && job.state !== 'complete' && !initialisingCore && !showWatch ? (
              <section part="notice" className={`desktop-update-job ${jobBusy ? 'is-busy' : ''}`} aria-label="Orbis update status" aria-live="polite">
                <strong part="notice.title">
                  {job.state === 'running' ? 'Installing Orbis' : job.state === 'recovering' ? 'Recovering Orbis' : 'Last update'}
                </strong>
                <span part="notice.text">{job.message || corePhase || (jobBusy ? 'Orbis will reopen automatically.' : job.state)}</span>
                {jobBusy && job.download && (job.phase === 'downloading' || (job.phase === 'installing' && job.download.phase === 'extracting')) ? (
                  <UpdateDownloadProgress value={job.download} />
                ) : null}
                {job.state === 'interrupted' ? (
                  <button part="button" type="button" disabled={recover.isPending} onClick={() => recover.mutate(job.id)}>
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
              <section part="notice" className="desktop-update-job is-busy" aria-label="Orbis update status" aria-live="polite">
                <strong part="notice.title">{coreUpdateTitle(showWatch.phase, showWatch.operation)}</strong>
                <span part="notice.text">{showWatch.message}</span>
              </section>
            ) : null}
            <div
              className="core-install-space"
              data-expanded={Boolean(!showWatch && initialisingCore)}
              inert={Boolean(showWatch || !initialisingCore)}
            >
              <div>
                <div className="core-install-card" ref={inView('orbis') ? install?.setSlot : undefined}>
                  <AnimatePresence initial={false}>
                    {!showWatch && initialisingCore && (!reviewing || Boolean(transfer)) ? (
                      <motion.div className="core-install-readout" exit={{ opacity: 0 }} transition={{ duration: 0.46 }}>
                        {(checkingCore || reviewing) && transfer ? (
                          <UpdateDownloadProgress value={transfer} verified={reviewing} />
                        ) : (
                          <section aria-label="Orbis update status" aria-live="polite">
                            <strong>{checkingCore ? 'Checking release…' : 'Suspending Orbis'}</strong>
                          </section>
                        )}
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                </div>
              </div>
            </div>
            {!closing && lastCoreUpdate?.status === 'error' && !initialisingCore && !activeWatch && !jobBusy ? (
              <p part="notice" data-level="error" className="desktop-update-note" role="alert">
                {updateRequestRejected(lastCoreUpdate.error)
                  ? lastCoreUpdate.error?.message
                  : 'Orbis is checking whether the update started. Check the update status before retrying.'}
              </p>
            ) : null}
            {recover.isError ? (
              <p part="notice" data-level="error" className="desktop-update-note" role="alert">
                {updateRequestRejected(recover.error) ? recover.error.message : 'Check the latest recovery status in Settings under About.'}
              </p>
            ) : null}
          </section>
        ),
    },
    release: {
      Icon: IconNotes,
      available: Boolean(notes),
      render: () =>
        notes ? (
          <div part="card" className="desktop-updates-card desktop-updates-release">
            <OrbisReleaseNotes
              key={`release ${otherId}`}
              latest={notes}
              installed={other ? other.version : build.data?.version}
              channel={other ? undefined : channels.data?.current}
              compact
              action={
                <a part="button" href={notes.url} target="_blank" rel="noreferrer" className="desktop-release-source">
                  <IconBrandGithub part="button.icon" size={17} aria-hidden="true" />
                  <span part="button.label" className="orbis-control-label">
                    View release on GitHub
                  </span>
                </a>
              }
            />
            {notes.imageManifestUrl ? null : <p>No Orbis image manifest is attached to this release.</p>}
          </div>
        ) : null,
    },
    system: {
      Icon: IconServerCog,
      render: () =>
        other ? (
          otherSystem && user.operator && (other.state.kind === 'online' || (other.state.kind !== 'offline' && otherSystem.os)) ? (
            <PairedSystemCard
              key={`system ${otherId}`}
              system={otherSystem}
              work={systemWork}
              elsewhere={{
                names: [
                  ...(canInstallHere ? [here] : []),
                  ...waitingSystems.filter((entry) => entry !== otherSystem).map(({ server }) => server.name),
                ],
                run: installEverywhere,
              }}
            />
          ) : null
        ) : (
          <section part="card" className="desktop-updates-card desktop-updates-host" aria-label="Operating system">
            <PackagePages
              history={
                lastPackageUpdate?.state === 'complete' ? (
                  <SystemUpdateProgress job={lastPackageUpdate} />
                ) : latestPackageJob?.kind === 'refresh' && latestPackageJob.state === 'complete' && latestPackageJob.lastUpdateOutput?.text ? (
                  <UpdateTerminal output={latestPackageJob.lastUpdateOutput} state="archived" />
                ) : null
              }
              available={user.operator && !systemJobActive && Boolean(packageInventory?.packageCount)}
              fullUpgrade={fullUpgrade}
              renderPackages={(lastUpdate, log) => (
                <>
                  {systemPackages.data?.truncated ? (
                    <output part="notice">Showing the first 1,000 packages. Check the host for the complete list.</output>
                  ) : null}
                  <div className="package-guidance">
                    {fullUpgrade ? (
                      <p part="notice" className="desktop-update-note">
                        This distribution requires a full upgrade. If the full set is unavailable, update it with the host package manager.
                      </p>
                    ) : readyPackageCount > 0 ? (
                      <p part="notice" className="desktop-update-note">
                        Clear a ready package to exclude it from this update.
                      </p>
                    ) : null}
                    {lastUpdate}
                  </div>
                  {log}
                  <div className="desktop-host-package-toolbar">
                    <label className="desktop-host-package-search">
                      <span>Filter package details</span>
                      <input
                        part="field"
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
                            part="button"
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
                  {!fullUpgrade && readyPackageCount > packageUpdateLimit ? (
                    <p part="notice" className="desktop-update-note">
                      Up to {packageUpdateLimit} packages can be updated at a time. Remaining updates will be listed after installation.
                    </p>
                  ) : null}
                  <ul part="list" className="desktop-host-package-list" aria-label="Available host package updates">
                    {matchingPackages.map((item) => (
                      <li part="list.item" className="desktop-host-package" key={item.name}>
                        <label className="desktop-host-package-title">
                          <input
                            part="checkbox"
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
                          <strong part="list.item.label">
                            {[...item.name.matchAll(/[^:-]*[:-]|[^:-]+$/g)].map((part) => (
                              <Fragment key={part.index}>
                                <WrapWords text={part[0]} />
                                <wbr />
                              </Fragment>
                            ))}
                          </strong>
                          {item.security ? (
                            <span part="status" data-level="warning">
                              Security
                            </span>
                          ) : null}
                          {readinessKnown && !item.ready ? <span part="status">Deferred</span> : null}
                        </label>
                        <p part="list.item.detail" className="desktop-host-package-versions">
                          <code>{item.installedVersion}</code>
                          <span aria-hidden="true">→</span>
                          <code>{item.candidateVersion}</code>
                        </p>
                        <small part="list.item.detail">{packageSources(item.sources)}</small>
                        <div className="desktop-host-package-foot">
                          <span>{packageSize(item.downloadBytes)}</span>
                          <button
                            part="button"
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
                  {matchingPackages.length === 0 ? <p part="empty">No packages match that search.</p> : null}
                  {selectedPackage ? (
                    <section part="section" className="desktop-host-changelog" aria-label={`${selectedPackage} changelog`}>
                      <div>
                        <strong part="section.title">{selectedPackage} changelog</strong>
                        <button part="button" type="button" onClick={() => setSelectedPackage(null)} aria-label="Close package changelog">
                          Close
                        </button>
                      </div>
                      {packageChangelog.isPending ? (
                        <p part="status" data-status="busy">
                          Reading the distribution changelog…
                        </p>
                      ) : null}
                      {packageChangelog.isError ? (
                        <p part="notice" data-level="error" role="alert">
                          The distribution changelog could not be read.
                        </p>
                      ) : null}
                      {packageChangelog.data?.available ? (
                        <>
                          <p>
                            {packageChangelog.data.source} · candidate {packageChangelog.data.candidateVersion}
                            {packageChangelog.data.truncated ? ' · Showing the first part' : ''}
                          </p>
                          <textarea
                            part="log"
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
              renderOverview={(details, expanded) => (
                <>
                  <div className="desktop-updates-product">
                    <OperatingSystemArtwork name={osName} />
                    <div className="desktop-updates-card-head desktop-updates-product-head">
                      <h2
                        part="card.title"
                        id={`${tabsId}-os-title`}
                        className="package-switch"
                        aria-label={expanded ? 'Package details' : 'Operating system'}
                      >
                        <span aria-hidden={expanded}>Operating system</span>
                        <span aria-hidden={!expanded}>Package details</span>
                      </h2>
                      {osName ? <p>{osName}</p> : null}
                    </div>
                    <div className="desktop-updates-product-content" hidden={systemJobActive}>
                      <div className="desktop-update-summary">
                        {needsTools ? (
                          <div className="os-setup" id={`${tabsId}-setup-tools`}>
                            <h3 part="section.title">Enable system updates</h3>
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
                                      : failedRefresh
                                        ? 'Couldn’t check for updates'
                                        : 'Up to date'
                                  : 'Couldn’t check which updates are ready'}
                              </strong>
                              {!fullUpgrade && readyPackageCount > 0 && (deferredPackageCount > 0 || selectedPackages.length !== readyPackageCount)
                                ? ` · ${selectedPackages.length} selected`
                                : null}
                              {!fullUpgrade && readyPackageCount > packageUpdateLimit ? ` · Up to ${packageUpdateLimit} per update` : null}
                            </p>
                            {(systemPackages.data.packageCount ?? 0) > 0 && (!readinessKnown || deferredPackageCount > 0) ? (
                              <p>
                                {systemPackages.data.packageCount} available
                                {readinessKnown && deferredPackageCount ? ` · ${deferredPackageCount} deferred by ${manager}` : ''}
                              </p>
                            ) : null}
                            {systemPackages.data.readiness === undefined ? <p>The system service needs an update first.</p> : null}
                          </div>
                        ) : null}
                      </div>
                      {user.operator && packageInventory?.checkedAt && !failedRefresh ? (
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
                        available={user.operator && !systemJobActive && (readyPackageCount > 0 || needsTools || installPackages.isPending)}
                        busy={installPackages.isPending}
                        aria-label={
                          needsTools
                            ? installPackages.isPending
                              ? 'Installing Orbis tools'
                              : 'Enable system updates'
                            : installPackages.isPending
                              ? packageRequestStage === 'checking'
                                ? 'Checking updates'
                                : 'Starting update'
                              : 'Update system'
                        }
                        ref={packageButton}
                        aria-haspopup={needsTools ? undefined : 'dialog'}
                        aria-expanded={needsTools ? undefined : confirmPackages || Boolean(packageReview)}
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
                        part="button"
                        type="button"
                        className="desktop-update-action"
                        aria-haspopup="dialog"
                        aria-expanded={Boolean(restartPlan)}
                        aria-busy={reviewRestart.isPending}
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
                        <IconPower part="button.icon" size={17} aria-hidden="true" />
                        <span part="button.label" className="orbis-control-label">
                          Restart
                        </span>
                      </button>
                    </div>
                  ) : null}

                  <UpdateQuestion
                    open={confirmPackages && !scanning && canInstallHere}
                    anchor={packageButton}
                    title={`Install ${selectedCount} ${selectedCount === 1 ? 'update' : 'updates'}?`}
                    text={`${
                      waitingSystems.length
                        ? `${waitsToo(
                            waitingSystems.map(({ server }) => server.name),
                            'system updates',
                          )} `
                        : ''
                    }Services may restart. You choose when to reboot. Package changes can’t be undone automatically.`}
                    name={here}
                    elsewhere={
                      waitingSystems.length
                        ? {
                            names: waitingSystems.map(({ server }) => server.name),
                            run: () => {
                              setClosingConfirmation(true);
                              setConfirmPackages(false);
                              installEverywhere(packageButton.current);
                            },
                          }
                        : undefined
                    }
                    confirmLabel="Install updates"
                    onClose={() => setConfirmPackages(false)}
                    onClosed={() => setClosingConfirmation(false)}
                    onConfirm={() => {
                      setClosingConfirmation(true);
                      setConfirmPackages(false);
                      if (canInstallHere) installHere();
                    }}
                  />
                  {packageReviewDialog}
                  {refreshPackages.isError ? <UpdateRequestError error={refreshPackages.error} /> : null}
                  {installPackages.isError ? <UpdateRequestError error={installPackages.error} /> : null}
                  {user.operator && restart?.available === false && !missingHostFeatures.length && !packageStatusUnavailable ? (
                    <p part="notice" className="desktop-update-note">
                      {restart.reason}
                    </p>
                  ) : null}
                  {restartError && !packageStatusUnavailable ? (
                    <p part="notice" data-level="error" role="alert">
                      Reconnecting to the server
                    </p>
                  ) : null}
                  {restart?.job?.state === 'failed' ? (
                    <p part="notice" data-level="error" role="alert">
                      The restart didn’t start
                    </p>
                  ) : null}
                  {reviewRestart.isError || applyRestart.isError ? (
                    <p part="notice" data-level="error" role="alert">
                      The restart didn’t start
                    </p>
                  ) : null}
                  <Dialog
                    modal={false}
                    open={Boolean(restartPlan)}
                    onOpenChange={(open) => {
                      if (!open && !applyRestart.isPending) closeRestartReview();
                    }}
                  >
                    <AnchoredDialogContent action anchor={restartReviewButton} data-action-tint="warning" closeDisabled={applyRestart.isPending}>
                      <DialogHeader>
                        <DialogTitle>Restart this server?</DialogTitle>
                      </DialogHeader>
                      <DialogDescription>Apps go offline until the server is ready</DialogDescription>
                      {restartReviewExpired || reviewRestart.isError || applyRestart.isError ? (
                        <div className="modal-body">
                          {restartReviewExpired ? (
                            <output part="notice" data-level="warning">
                              These details expired
                            </output>
                          ) : null}
                          {reviewRestart.isError || applyRestart.isError ? (
                            <p part="notice" data-level="error" role="alert">
                              The restart didn’t start
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                      <ActionConfirmationChoices
                        cancelLabel="Cancel"
                        confirmLabel={applyRestart.isPending ? 'Restarting…' : 'Restart'}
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
                  {needsTools && !packageJob.isError ? null : externalPackages && !packageJob.isError && systemPackages.data?.available === false ? (
                    <p part="notice" className="desktop-update-note">
                      {systemPackages.data.reason || 'Manage operating system updates on the host.'}
                    </p>
                  ) : packageStatusUnavailable ? (
                    <div part="notice" data-level="error" className="desktop-host-package-error" role="alert">
                      <p part="notice.text">Couldn’t check for updates</p>
                    </div>
                  ) : null}
                  <AnimatePresence mode="wait">
                    {latestPackageJob && latestPackageJob.state !== 'complete' && latestPackageJob.kind !== 'refresh' ? (
                      <SystemUpdateActivity key={latestPackageJob.id} job={latestPackageJob} />
                    ) : null}
                  </AnimatePresence>
                </>
              )}
            />
          </section>
        ),
    },
    sentinel: {
      Icon: IconShieldCheck,
      render: () => (
        <SentinelStatus
          key={`sentinel ${otherId}`}
          active={visible && inView('sentinel') && (!other || other.state.kind === 'online')}
          server={other?.server}
        >
          {other ? (
            other.connection ? (
              <div className="desktop-sentinel-connection">
                <h3 part="section.title">System connection</h3>
                <p>{other.connection}</p>
              </div>
            ) : null
          ) : user.operator ? (
            <div id={`${tabsId}-host-help`} className="desktop-sentinel-connection">
              <h3 part="section.title">System connection</h3>
              {host.isPending ? (
                <output part="status" data-status="busy">
                  Checking connection…
                </output>
              ) : null}
              {host.isError ? (
                <p part="notice" data-level="error" role="alert">
                  {restarting ? watch.message : 'Waiting for the system service to respond.'}
                </p>
              ) : null}
              {!host.isError && host.data ? (
                host.data.available ? (
                  missingHostFeatures.length ? (
                    <>
                      <p>
                        <strong>System service update needed</strong>
                      </p>
                      <p>Update the system service to enable {missingHostFeatures.join(' and ')}.</p>
                      <a
                        part="button"
                        className="desktop-update-action secondary"
                        href="https://github.com/twentylines/orbis#install"
                        target="_blank"
                        rel="noreferrer"
                      >
                        View setup guide
                      </a>
                    </>
                  ) : (
                    <p>System connected</p>
                  )
                ) : (
                  <p>{restarting ? watch.message : host.data.reason || 'System service disconnected.'}</p>
                )
              ) : null}
            </div>
          ) : null}
        </SentinelStatus>
      ),
    },
  };
  const searchFor = (id?: UpdateSection) =>
    new URLSearchParams([...(id ? [['section', id]] : []), ...(otherId ? [[serverParam, otherId]] : [])]).toString();
  const chooses: UpdateSection[] = ['orbis', 'apps', 'system'];
  const modules = updateSections.map(
    ({ id, label }): PageModule<UpdateSection> => ({
      id,
      label,
      available: true,
      headed: true,
      ...pieces[id],
      render: () => (
        <>
          {themed && chooses.includes(id) ? <ThemedServerList /> : null}
          {pieces[id].render()}
        </>
      ),
    }),
  );

  return (
    <OrbisMotionConfig>
      <div
        className="desktop-updates"
        data-check-transition={scanning ? 'check' : animateCheck || undefined}
        data-switched={seen.switched || undefined}
      >
        <UpdateServers servers={serverUpdates} checking={scanning} />
        {quietOther && !scanning ? (
          <output key={otherId} className="desktop-update-scanning desktop-update-running" aria-live="polite">
            {quietOther.state.kind === 'updating' ? (
              <strong className="work-wait">Updating {quietOther.server.name}…</strong>
            ) : (
              <strong>{`${quietOther.server.name} is ${awayWord(quietOther.state)}`}</strong>
            )}
          </output>
        ) : null}
        <div className="desktop-updates-toolbar" hidden={Boolean(quietOther) && !scanning}>
          {shown ? null : (
            <SelectionGroup className="desktop-updates-tabs" role="tablist" aria-label="Update views">
              {(
                [
                  {
                    key: 'system',
                    label: 'System',
                    Icon: IconServerCog,
                    count: other ? shownUpdates.orbis + shownUpdates.system : readyPackageCount + Number(Boolean(orbisUpdateAvailable)),
                  },
                  {
                    key: 'apps',
                    label: 'Applications',
                    Icon: IconPackage,
                    count: other || (appTasks.data && !apps.isError && apps.data) ? count : null,
                  },
                ] as const
              ).map(({ key, label, Icon, count }, index, tabs) => (
                <button
                  part="tab"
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
                      <span className="orbis-control-label">{count}</span>
                    </span>
                  ) : null}
                </button>
              ))}
            </SelectionGroup>
          )}
          <div part="page.actions" className="desktop-updates-toolbar-actions">
            <UpdateCheckButton checking={scanning} disabled={!visible} onCheck={() => void checkUpdates()} />
            {other ? null : (
              <Link part="button" className="desktop-update-action secondary desktop-updates-settings" to="/settings?tab=updates">
                <IconSettings part="button.icon" size={18} aria-hidden="true" />{' '}
                <span part="button.label" className="orbis-control-label">
                  Update settings
                </span>
              </Link>
            )}
          </div>
        </div>
        {scanning ? (
          <output part="status" data-status="busy" className="desktop-update-scanning" aria-live="polite">
            <WorkProgress label="Checking for updates" value={undefined} />
            <strong className={themed ? undefined : 'work-wait'}>Checking for updates…</strong>
            {themed ? <RecoveryProgressBar label="Checking for updates" variant="scan" /> : null}
          </output>
        ) : null}
        <div
          part="page.main"
          className="desktop-update-views"
          hidden={scanning || Boolean(quietOther)}
          inert={scanning || Boolean(quietOther)}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && event.animationName === 'update-view-reveal') setAnimateCheck(false);
          }}
        >
          {shown ? (
            <ShownModules
              page="updates"
              shown={shown}
              modules={modules}
              current={requested}
              open={(id) => void navigate({ search: searchFor(id as UpdateSection) })}
              actions={{ 'check-updates': scanning || !visible ? undefined : () => void checkUpdates() }}
              values={{
                'updates.checking': scanning,
                ...(other && { 'updates.available': updatesOf(shownUpdates), 'updates.orbis': shownUpdates.orbis > 0 }),
              }}
              back={{ label: 'All updates', run: () => void navigate({ search: searchFor() }) }}
            />
          ) : (
            <Fragment key={otherId}>
              {pieces.apps.render()}

              <div
                part="tab.panel"
                className="desktop-updates-grid"
                id={`${tabsId}-system-panel`}
                role="tabpanel"
                aria-labelledby={`${tabsId}-system-tab`}
                hidden={section !== 'system'}
              >
                <div className="desktop-release-overview">
                  {pieces.orbis.render()}
                  {pieces.release.render()}
                </div>
                {pieces.system.render()}
                {pieces.sentinel.render()}
              </div>
            </Fragment>
          )}
          {other ? packageReviewDialog : null}
          <PairedPackageReview {...systemWork} />
        </div>
      </div>
    </OrbisMotionConfig>
  );
}
