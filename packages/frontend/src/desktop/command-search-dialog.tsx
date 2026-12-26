import { useDecided } from '@/modules/themes/active-look';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { createSearchMatcher } from '@runtipi/common/search';
import { useAppContext } from '@/context/app-context';
import { isComposingInput } from '@/lib/keyboard-input';
import {
  searchSettings,
  settingsReviewPath,
  settingsSections,
  resolveSettingsSection,
  settingsCatalogue,
  settingAvailable,
} from '@/modules/settings/helpers/settings-catalogue';
import { useSettingToggles } from '@/modules/settings/hooks/use-setting-toggles';
import { Switch } from '@/components/ui/Switch/Switch';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { getInstalledAppsOptions, searchAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { AppLogo } from '@/components/app-logo/app-logo';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import * as Dialog from '@radix-ui/react-dialog';
import { dockerCardId, dockerInventory, dockerStatus, revealDockerCard, selectDockerApps } from './docker-inventory';
import { IconBrandDocker, IconMessageCircle, IconSearch, IconSettings, IconX } from '@tabler/icons-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type CSSProperties,
} from 'react';
import { useLocation, useNavigate } from 'react-router';
import { openAssistant } from '@/modules/assistant/assistant-access';
import { desktopSearchSections } from './navigation';
import { commandSearchEvent, commandSearchScope } from './command-search-event';
import { SearchSettingChoices } from './command-search-setting-choices';
import { useAppLauncher } from './app-launcher';
import { appDestinations } from './app-destinations';
import { useClusterApps, usePairedServers } from './paired-apps';
import { usePlatformAccess } from './platform-access-context';
import { privateAppAccessMessage } from './platform-access';
import { primaryAppAddress } from './app-opening';
import { activateSearchResult, defaultSearchResult, type SearchAction } from './command-search-actions';
import { commandSearchSuggestion } from './command-search-suggestion';
import { calculate } from './search-calculator';
import { inferLocalCurrency, parseCurrencyQuery } from './search-currency';
import { SearchCalculatorResult, useSearchCalculation } from './search-calculator-result';
import { copyText } from '@/lib/clipboard';
import './command-search.css';
import { Suspense } from 'react';
import { DesktopPreferencesContext } from './preferences-context';
import { appSearchIntent, availableAppCommands, searchPalettePresets } from './search-intent';
import { SearchPalette } from './command-search-palette';
import type { SearchAppAction } from './command-search-app-action';
import { SearchAppCommandControls } from './command-search-app-controls';
import { createLazy } from '@/lib/lazy-component';
import { storeLabel } from '@/modules/app/components/app-source/app-source';
import { catalogueOffers } from '@/modules/app/helpers/catalogue-compatibility';
const searchAppActionDialog = createLazy(
  () => import('./command-search-app-action'),
  (module) => module.default,
);
const SearchAppActionDialog = searchAppActionDialog.Component;

type SearchResult = SearchAction & {
  id: string;
  label: string;
  detail: string;
  icon: ReactNode;
  settingId?: string;
  actionLabel?: string;
  managePath?: string;
  commands?: SearchAppAction[];
  question?: string;
};
const searchScopes = [
  ['all', 'All'],
  ['apps', 'Apps'],
  ['actions', 'Actions'],
  ['settings', 'Settings'],
  ['monitor', 'Monitor'],
  ['store', 'Store'],
] as const;
type SearchScope = (typeof searchScopes)[number][0];
const destinationDetails: Record<string, string> = {
  Workspace: 'Launch apps and see current server status',
  Apps: 'Manage installed apps, settings and external links',
  Store: 'Find and install server apps',
  Monitor: 'CPU, memory, containers and host processes',
  Updates: 'Orbis, apps and operating system updates',
  Settings: 'Appearance, account and server preferences',
  'Task centre': 'Active operations and task history',
  Performance: 'CPU, memory and network charts',
  CPU: 'Utilisation, frequency, logical processors and recorded history',
  Memory: 'RAM, swap and recorded history',
  Network: 'Traffic, bandwidth and recorded history',
  Storage: 'Filesystems, capacity and disk activity',
  Devices: 'Host disks and network interfaces',
  GPU: 'Graphics utilisation, temperature and video memory',
  Sensors: 'Temperatures, fans and hardware readings',
  Containers: 'Docker health and resource usage',
  Processes: 'Host processes and resource usage',
  'Device history': 'Storage activity and network history',
  'Drive health': 'SMART warnings, drive wear and disk self-tests',
  Customise: 'Colours, wallpaper, text size and workspace',
  Security: 'Password, passkeys and two-factor authentication',
  General: 'Server, time zone and network preferences',
  'Store settings': 'Manage app repositories and sources',
  'System logs': 'Read Orbis and server diagnostics',
};
const appPath = (urn: string, catalogue = false) => {
  const [appId = '', storeId = ''] = urn.split(':');
  return `/${catalogue ? 'app-store' : 'apps'}/${encodeURIComponent(storeId)}/${encodeURIComponent(appId)}`;
};
const easing = 'cubic-bezier(.32, 0, .18, 1)';
const poseKeys = ['left', 'top', 'width', 'height', 'borderRadius', 'backgroundColor', 'borderColor', 'paddingInline', 'columnGap'] as const;

function currentPose(element: HTMLElement): Keyframe {
  const style = getComputedStyle(element);
  return Object.fromEntries(poseKeys.map((key) => [key, style[key]]));
}
const currentOpacity = (element: HTMLElement | null) => (element ? getComputedStyle(element).opacity : null);

function triggerPose(opener: HTMLElement, bounds: { left: number; top: number }): Keyframe {
  const origin = opener.getBoundingClientRect();
  const icon = opener.querySelector('svg')?.getBoundingClientRect();
  const style = getComputedStyle(opener);
  return {
    left: `${origin.left - bounds.left}px`,
    top: `${origin.top - bounds.top}px`,
    width: `${origin.width}px`,
    height: `${origin.height}px`,
    borderRadius: style.borderRadius,
    backgroundColor: style.backgroundColor,
    borderColor: style.borderColor,
    paddingInline: icon ? `${icon.left - origin.left - Number.parseFloat(style.borderLeftWidth)}px` : style.paddingInline,
    columnGap: style.columnGap,
  };
}

export function CommandSearchDialog({
  initialOpen = false,
  initialScope = 'all',
  initialReturnFocus = null,
  consumeInitialQuery,
}: {
  initialOpen?: boolean;
  initialScope?: SearchScope;
  initialReturnFocus?: HTMLElement | null;
  consumeInitialQuery?: () => string;
} = {}) {
  const { user, userSettings, assistantReady } = useAppContext();
  const openApp = useAppLauncher();
  const access = usePlatformAccess();
  const tailscale = access.detected;
  const http = typeof window !== 'undefined' && window.location.protocol === 'http:';
  const decided = useDecided();
  const ownPresets = useContext(DesktopPreferencesContext)?.preferences.colours.presets ?? [];
  const settingsAccess = useMemo(
    () => ({
      operator: user.operator === true,
      advanced: userSettings.advancedSettings === true,
      http,
      tailscale,
      decided,
    }),
    [user.operator, userSettings.advancedSettings, http, tailscale, decided],
  );
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const open = suggestion !== null;
  const [appAction, setAppAction] = useState<SearchAppAction | null>(null);
  const pendingAppAction = useRef<SearchAppAction | null>(null);
  const pendingQuestion = useRef<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [glassBlurEnabled, setGlassBlurEnabled] = useState(false);
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [scope, setScope] = useState<SearchScope>(initialScope);
  const [copyFeedback, setCopyFeedback] = useState({ query: '', message: '' });
  const [bar, setBar] = useState({ left: 24, top: 24, width: 600, height: 64, available: 600 });
  const [panelElement, setPanelElement] = useState<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const dropdown = useRef<HTMLDivElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const motions = useRef<Animation[]>([]);
  const pendingPath = useRef<string | null>(null);
  const openRef = useRef(false);
  const closingRef = useRef(false);
  const expandedPose = useRef<Keyframe | null>(null);
  const bindPanel = useCallback((element: HTMLDivElement | null) => {
    panel.current = element;
    setPanelElement(element);
  }, []);
  const navigate = useNavigate();
  const { pathname, search: locationSearch, hash } = useLocation();
  const currentPath = pathname + locationSearch + hash;
  const queryClient = useQueryClient();
  const query = search.trim();
  const matchedSettings = query && (scope === 'all' || scope === 'settings') ? searchSettings(query, settingsAccess) : [];
  const toggles = useSettingToggles(
    matchedSettings.map((entry) => entry.id),
    open && !closing,
  );
  const localCurrency = inferLocalCurrency(
    userSettings.timeZone,
    user.locale,
    typeof window === 'undefined' ? undefined : Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const localCurrencyCode = localCurrency?.code;
  const utilityQuery = parseCurrencyQuery(query, localCurrency) !== null || calculate(query) !== null;
  const calculator = useSearchCalculation(query, userSettings.timeZone, user.locale, open && !closing && scope === 'all');
  const copyCalculation = async () => {
    if (!calculator?.copyValue) return;
    const copied = await copyText(calculator.copyValue);
    setCopyFeedback({ query, message: copied ? 'Result copied' : 'Copy was unavailable. Select the result to copy it manually.' });
  };
  const installed = useQuery({ ...getInstalledAppsOptions(), enabled: open && !closing, staleTime: 15000 });
  const searchApps = scope === 'all' || scope === 'apps';
  const includeDocker = open && searchApps && !utilityQuery;
  const pairedLists = useClusterApps(usePairedServers(), { needed: open && !closing && searchApps && !utilityQuery, health: false });
  const docker = useQuery({ ...dockerInventory, enabled: includeDocker && !closing, retry: false });
  const catalogue = useQuery({
    ...searchAppsOptions({ query: { search: debounced, pageSize: 24 } }),
    enabled: open && !closing && !utilityQuery && debounced.length > 0 && (scope === 'all' || scope === 'store'),
    staleTime: 30000,
  });
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query), 220);
    return () => window.clearTimeout(timer);
  }, [query]);

  const readBar = useCallback(() => {
    const bounds = trigger.current?.closest('.desktop-system-bar, [data-search-place]')?.getBoundingClientRect();
    if (!bounds) return null;
    const viewport = window.visualViewport;
    return {
      left: bounds.left,
      top: bounds.top,
      width: bounds.width,
      height: bounds.height,
      available: Math.max(120, (viewport ? viewport.offsetTop + viewport.height : window.innerHeight) - bounds.bottom - 30),
    };
  }, []);
  const startTogether = useCallback(() => {
    const started = document.timeline.currentTime;
    if (started !== null) for (const motion of motions.current) motion.startTime = started;
  }, []);
  const cancelMotions = useCallback(() => {
    for (const motion of motions.current) motion.cancel();
    motions.current = [];
  }, []);
  const openSearch = useCallback(() => {
    if (!closingRef.current && !panel.current) returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!openRef.current) {
      openRef.current = true;
      const installedApps = queryClient.getQueryData(getInstalledAppsOptions().queryKey);
      setSuggestion(
        commandSearchSuggestion(
          installedApps?.installed,
          localCurrencyCode,
          Math.random,
          settingsCatalogue
            .filter((entry) => entry.id !== 'assistant' && entry.id !== 'orbis-integration' && settingAvailable(entry, settingsAccess))
            .map((entry) => entry.label),
        ),
      );
    }
    const glassFilter = getComputedStyle(document.documentElement).getPropertyValue('--desktop-glass-filter').trim();
    setGlassBlurEnabled(
      glassFilter !== '' &&
        glassFilter !== 'none' &&
        (CSS.supports('backdrop-filter', glassFilter) || CSS.supports('-webkit-backdrop-filter', glassFilter)),
    );
    const next = readBar();
    if (next) setBar(next);
    if (closingRef.current && header.current && expandedPose.current) {
      const element = header.current;
      const pose = currentPose(element);
      const resultOpacity = currentOpacity(dropdown.current);
      const veilOpacity = currentOpacity(backdrop.current);
      closingRef.current = false;
      pendingPath.current = null;
      cancelMotions();
      setClosing(false);
      if (!prefersReducedMotion()) {
        const timing = { duration: 460, easing };
        const enter = element.animate([pose, expandedPose.current], timing);
        enter.id = 'orbis-search-bar-open';
        motions.current = [enter];
        if (dropdown.current) motions.current.push(dropdown.current.animate([{ opacity: resultOpacity }, { opacity: 1 }], timing));
        if (backdrop.current) motions.current.push(backdrop.current.animate([{ opacity: veilOpacity }, { opacity: 1 }], timing));
        startTogether();
      }
      input.current?.focus({ preventScroll: true });
    }
  }, [readBar, startTogether, cancelMotions, queryClient, localCurrencyCode, settingsAccess]);
  const finishClose = useCallback(() => {
    if (!closingRef.current) return;
    closingRef.current = false;
    openRef.current = false;
    setSuggestion(null);
    setClosing(false);
    if (pendingAppAction.current) {
      setAppAction(pendingAppAction.current);
      pendingAppAction.current = null;
    }
    if (pendingQuestion.current !== null) {
      openAssistant(pendingQuestion.current);
      pendingQuestion.current = null;
    }
    setSearch('');
    setDebounced('');
    setScope('all');
    const path = pendingPath.current;
    pendingPath.current = null;
    if (path && path !== currentPath) void navigate(path);
    else if (path) revealDockerCard(hash);
  }, [currentPath, hash, navigate]);

  const close = useCallback(
    (path?: string) => {
      if (closingRef.current) return;
      closingRef.current = true;
      pendingPath.current = path ?? null;
      setClosing(true);
      const element = header.current;
      const opener = trigger.current;
      const origin = opener?.getBoundingClientRect();
      const bounds = panel.current?.getBoundingClientRect();
      if (!element || !opener || !origin || !bounds || prefersReducedMotion()) {
        finishClose();
        return;
      }
      const pose = currentPose(element);
      const resultOpacity = currentOpacity(dropdown.current);
      const veilOpacity = currentOpacity(backdrop.current);
      cancelMotions();
      const options = { duration: 360, easing, fill: 'forwards' as const };
      const exit = element.animate([pose, triggerPose(opener, bounds)], options);
      exit.id = 'orbis-search-bar-close';
      motions.current = [exit];
      if (dropdown.current)
        motions.current.push(dropdown.current.animate([{ opacity: resultOpacity }, { opacity: 0 }], { ...options, duration: 180 }));
      if (backdrop.current) motions.current.push(backdrop.current.animate([{ opacity: veilOpacity }, { opacity: 0 }], options));
      startTogether();
      void exit.finished.then(
        () => {
          if (motions.current.includes(exit)) finishClose();
        },
        () => undefined,
      );
    },
    [startTogether, cancelMotions, finishClose],
  );

  useLayoutEffect(() => {
    if (!open || !panelElement) return;
    const element = header.current;
    const opener = trigger.current;
    const origin = opener?.getBoundingClientRect();
    const bounds = readBar();
    if (!element || !opener || !origin || !bounds) return;
    setBar(bounds);
    if (!prefersReducedMotion()) {
      const targetStyle = getComputedStyle(element);
      expandedPose.current = {
        left: '0px',
        top: '0px',
        width: `${bounds.width}px`,
        height: `${bounds.height}px`,
        borderRadius: '18px',
        backgroundColor: 'transparent',
        borderColor: 'transparent',
        paddingInline: targetStyle.paddingInline,
        columnGap: targetStyle.columnGap,
      };
      const enter = element.animate([triggerPose(opener, bounds), expandedPose.current], { duration: 460, easing });
      enter.id = 'orbis-search-bar-open';
      motions.current = [enter];
      // An icon-only button has no room for the field, so both arrive as it widens.
      if (!opener.querySelector('span')?.offsetWidth) {
        for (const part of element.querySelectorAll('.desktop-search-query, .desktop-search-close'))
          motions.current.push(part.animate([{ opacity: 0 }, { opacity: 0, offset: 0.3 }, { opacity: 1 }], { duration: 460, easing: 'ease-out' }));
      }
      if (dropdown.current) {
        // Keep the glass and one-pixel card borders on their final pixel grid.
        const results = dropdown.current.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: 360,
          delay: 100,
          easing,
          fill: 'backwards',
        });
        results.id = 'orbis-search-results-open';
        motions.current.push(results);
      }
      if (backdrop.current) motions.current.push(backdrop.current.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260 }));
      startTogether();
    }
    let width = window.innerWidth;
    const resize = () => {
      const next = readBar();
      if (next) setBar(next);
      // A phone keyboard only changes the height, midway through either morph.
      if (width === window.innerWidth) return;
      width = window.innerWidth;
      cancelMotions();
      if (closingRef.current) finishClose();
    };
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    return () => {
      cancelMotions();
      window.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('resize', resize);
    };
  }, [open, panelElement, readBar, startTogether, cancelMotions, finishClose]);

  const didInitialOpen = useRef(false);
  useLayoutEffect(() => {
    if (!initialOpen || didInitialOpen.current) return;
    didInitialOpen.current = true;
    const queued = consumeInitialQuery?.();
    if (queued) setSearch(queued);
    openSearch();
    returnFocus.current = initialReturnFocus ?? trigger.current;
  }, [initialOpen, initialReturnFocus, consumeInitialQuery, openSearch]);

  useEffect(() => {
    const requested = (event: Event) => {
      setScope(commandSearchScope(event));
      openSearch();
    };
    window.addEventListener(commandSearchEvent, requested);
    return () => window.removeEventListener(commandSearchEvent, requested);
  }, [openSearch]);

  useEffect(() => {
    if (!open) return;
    const stopBackgroundScroll = (event: WheelEvent | TouchEvent) => {
      if (event.ctrlKey || ('touches' in event && event.touches.length > 1)) return;
      if (event.target instanceof Element && event.target.closest('.desktop-search-results')) return;
      event.preventDefault();
    };
    const options = { capture: true, passive: false };
    window.addEventListener('wheel', stopBackgroundScroll, options);
    window.addEventListener('touchmove', stopBackgroundScroll, options);
    return () => {
      window.removeEventListener('wheel', stopBackgroundScroll, true);
      window.removeEventListener('touchmove', stopBackgroundScroll, true);
    };
  }, [open]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (closingRef.current || !open) openSearch();
        else close();
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [open, close, openSearch]);

  const needle = query.toLocaleLowerCase();
  const match = createSearchMatcher(query);
  const intent = appSearchIntent(query);
  const appMatch = createSearchMatcher(intent?.query ?? query);
  const presets = !decided.has('palette') && (scope === 'all' || scope === 'settings') ? searchPalettePresets(query, ownPresets) : [];
  const sections: SearchResult[] = desktopSearchSections
    .filter(
      ({ path }) =>
        !path.startsWith('/settings?tab=') ||
        settingsAccess.operator ||
        !['general', 'updates', 'backups', 'cluster', 'logs'].includes(resolveSettingsSection(new URLSearchParams(path.split('?')[1]).get('tab'))),
    )
    .filter((section) => match(section.label, section.keywords) > 0)
    .sort((a, b) => match(b.label, b.keywords) - match(a.label, a.keywords))
    .filter(
      ({ path }) =>
        scope === 'all' ||
        (scope === 'settings' && path.startsWith('/settings')) ||
        (scope === 'monitor' && (path.startsWith('/monitor') || path === '/tasks')) ||
        (scope === 'apps' && path === '/apps') ||
        (scope === 'store' && path === '/app-store'),
    )
    .filter(({ path }) => query || scope !== 'all' || ['/dashboard', '/apps', '/app-store', '/monitor', '/updates', '/settings'].includes(path))
    .map(({ path, label, Icon }) => ({
      id: path,
      path,
      label,
      detail: destinationDetails[label] ?? '',
      icon: <Icon size={22} aria-hidden="true" />,
    }));
  const matchedApps = (installed.data?.installed ?? [])
    .filter(({ info }) => info.available && appMatch(info.name, `${info.short_desc} ${info.urn}`) > 0)
    .sort((a, b) => appMatch(b.info.name, b.info.short_desc) - appMatch(a.info.name, a.info.short_desc))
    .slice(0, query || scope === 'apps' ? 24 : 6);
  const installedResults: SearchResult[] = matchedApps.map(({ info, app, metadata }) => {
    const launchUrl = primaryAppAddress(
      appDestinations({ info, app, metadata }, userSettings, window.location.hostname, access),
      window.location.origin,
    );
    const privateAccessUnavailable = access.restricted && app.status === 'running' && !info.no_gui && !launchUrl && intent?.action !== 'manage';
    return {
      id: info.urn,
      path: appPath(info.urn),
      managePath: appPath(info.urn),
      label: info.name,
      detail: privateAccessUnavailable
        ? privateAppAccessMessage(access.apps?.get(info.urn), access.appsPending, access.appsFailed, access.status)
        : info.short_desc,
      icon: <AppLogo urn={info.urn} size={32} alt="" />,
      launch:
        launchUrl && intent?.action !== 'manage'
          ? { urn: info.urn, name: info.name, categories: info.categories, launchUrl, manageUrl: appPath(info.urn) }
          : undefined,
    };
  });
  const pairedResults: SearchResult[] = pairedLists
    .flatMap(({ apps }) => apps)
    .filter(({ entry, server }) => entry.info.available && appMatch(entry.info.name, `${server.name} ${entry.info.urn}`) > 0)
    .sort((a, b) => appMatch(b.entry.info.name) - appMatch(a.entry.info.name) || a.entry.info.name.localeCompare(b.entry.info.name))
    .slice(0, query || scope === 'apps' ? 24 : 0)
    .map(({ key, entry, server, logoUrl, path, request, reason, stale }) => ({
      id: key,
      path,
      managePath: path,
      label: entry.info.name,
      detail: (intent?.action !== 'manage' && reason) || `On ${server.name}${stale ? ', which is offline' : ''}`,
      icon: <AppLogo urn={entry.info.urn} url={logoUrl} size={32} alt="" />,
      launch: intent?.action === 'manage' ? undefined : request,
    }));
  const storeResults: SearchResult[] =
    query && !utilityQuery && debounced === query
      ? (catalogue.data?.data ?? []).filter(catalogueOffers).map((info) => ({
          id: info.urn,
          path: appPath(info.urn, true),
          label: info.name,
          detail: info.store ? `${storeLabel(info.store)} · ${info.short_desc}` : info.short_desc,
          icon: <AppLogo urn={info.urn} size={32} alt="" />,
        }))
      : [];
  const settingResults: SearchResult[] = matchedSettings.map((entry) => ({
    id: `setting-${entry.id}`,
    settingId: entry.id,
    path: settingsReviewPath(entry),
    actionLabel: entry.review?.label,
    label: entry.label,
    detail: `Settings · ${settingsSections.find((section) => section.id === entry.section)?.label}`,
    icon: <IconSettings size={22} aria-hidden="true" />,
  }));
  const actionResults: SearchResult[] =
    query && user.operator && (intent?.query ?? query).trim()
      ? matchedApps.flatMap(({ info, app }, index) => {
          const commands = availableAppCommands(app.status);
          const result = installedResults[index];
          if (!result || !commands.length || appMatch(info.name, info.urn) <= 0) return [];
          return [{ ...result, commands: commands.map((action) => ({ action, urn: info.urn, name: info.name })) }];
        })
      : [];
  const asking = assistantReady && settingsAccess.operator && scope === 'all' && !utilityQuery;
  const askResults: SearchResult[] = asking
    ? [
        {
          id: 'ask-orbis',
          path: '',
          question: match('Assistant', 'ask ai chat') > 0 ? '' : query,
          label: 'Ask',
          detail: query ? `“${query}”` : 'Questions about this server',
          icon: <IconMessageCircle size={22} aria-hidden="true" />,
        },
      ]
    : [];
  const destinationGroup = {
    name: query ? 'Pages and tools' : scope === 'all' ? 'Quick destinations' : 'Pages and tools',
    items: query ? sections : [...sections, ...askResults],
  };
  const settingsGroup = { name: 'Settings', items: settingResults };
  const dockerResults: SearchResult[] = includeDocker
    ? selectDockerApps(docker.data?.apps ?? [], { search: intent?.query ?? query, category: '', sort: 'az' })
        .slice(0, query || scope === 'apps' ? 24 : 6)
        .map(({ entry }) => ({
          id: entry.id,
          path: `/apps?q=${encodeURIComponent(entry.name)}#${dockerCardId(entry.id)}`,
          label: entry.name,
          detail: dockerStatus(entry),
          icon: <IconBrandDocker size={24} aria-hidden="true" />,
        }))
    : [];
  const appGroups = [
    { name: 'Installed apps', items: searchApps ? [...installedResults, ...pairedResults] : [] },
    { name: 'Docker apps', items: dockerResults },
  ];
  const groups = [
    ...(query ? appGroups : []),
    ...(sections.some((section) => section.label.toLocaleLowerCase() === needle)
      ? [destinationGroup, settingsGroup]
      : [settingsGroup, destinationGroup]),
    ...(query ? [] : appGroups),
    { name: 'Actions', items: scope === 'actions' ? actionResults : [] },
    { name: 'Store', items: scope === 'all' || scope === 'store' ? storeResults : [] },
    { name: 'Assistant', items: query ? askResults : [] },
  ];
  const activateResult = (result: SearchResult) => {
    if (result.question === undefined) return activateSearchResult(result, openApp, close);
    pendingQuestion.current = result.question;
    close();
  };
  const requestAppCommand = (request: SearchAppAction) => {
    pendingAppAction.current = request;
    close();
  };
  const searchingStore = scope === 'all' || scope === 'store';
  const loadingStore = searchingStore && !utilityQuery && query.length > 0 && (debounced !== query || catalogue.isPending);
  const firstResult = defaultSearchResult(groups.flatMap((group) => group.items).filter(({ question }) => question === undefined || !loadingStore));

  const handleResultKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...(panel.current?.querySelectorAll<HTMLButtonElement>('[data-search-result]') ?? [])].filter(
      (button) => button.getClientRects().length > 0,
    );
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1);
    if (next < 0) input.current?.focus();
    else buttons[Math.min(next, buttons.length - 1)]?.focus();
  };

  return (
    <>
      <Dialog.Root
        open={open}
        onOpenChange={(next) => {
          if (next) openSearch();
          else close();
        }}
      >
        <Dialog.Trigger asChild>
          <button
            ref={trigger}
            type="button"
            className="desktop-search-trigger"
            aria-label="Search Orbis"
            data-search-open={open}
            data-search-closing={closing}
            onClick={(event) => event.currentTarget.focus({ preventScroll: true })}
          >
            <IconSearch size={20} aria-hidden="true" />
            <span>Search</span>
            <kbd>⌘/Ctrl K</kbd>
          </button>
        </Dialog.Trigger>
        {open ? (
          <Dialog.Portal>
            <div ref={backdrop} className="desktop-search-backdrop" style={{ top: bar.top + bar.height }} data-closing={closing} aria-hidden="true" />
            <Dialog.Content
              ref={bindPanel}
              part="popover"
              className="desktop-search-surface"
              aria-describedby={undefined}
              style={
                {
                  left: bar.left,
                  top: bar.top,
                  width: bar.width,
                  '--desktop-search-bar-height': `${bar.height}px`,
                  '--desktop-search-available': `${bar.available}px`,
                } as CSSProperties
              }
              data-closing={closing}
              data-glass-blur={glassBlurEnabled}
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                input.current?.focus({ preventScroll: true });
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                const target = returnFocus.current;
                (target?.isConnected && target !== document.body && !target.closest('[inert], [hidden]') ? target : trigger.current)?.focus({
                  preventScroll: true,
                });
              }}
              onEscapeKeyDown={(event) => {
                event.preventDefault();
                close();
              }}
              onInteractOutside={(event) => {
                event.preventDefault();
                if (event.target instanceof Element && event.target.closest('.orbis-notifications')) return;
                close();
              }}
            >
              <Dialog.Title className="visually-hidden">Search Orbis</Dialog.Title>
              <div className="desktop-search-content">
                <div ref={header} className="desktop-search-input">
                  <IconSearch size={20} aria-hidden="true" />
                  <span className="desktop-search-query">
                    <input
                      ref={input}
                      part="search.field"
                      id="orbis-command-query"
                      data-focus-surface="parent"
                      value={search}
                      type="search"
                      autoComplete="off"
                      onChange={(event) => {
                        setSearch(event.target.value);
                        if (!event.target.value.trim() && scope === 'actions') setScope('all');
                      }}
                      placeholder={suggestion ?? undefined}
                      aria-label="Search Orbis"
                      aria-controls="desktop-search-results"
                      onKeyDown={(event) => {
                        if (isComposingInput(event.nativeEvent)) return;
                        if (event.key === 'Enter' && calculator) {
                          event.preventDefault();
                          void copyCalculation();
                          return;
                        }
                        if (event.key === 'Enter' && firstResult) {
                          event.preventDefault();
                          activateResult(firstResult);
                        }
                        if (event.key === 'ArrowDown') {
                          event.preventDefault();
                          panel.current?.querySelector<HTMLButtonElement>('[data-search-result]')?.focus();
                        }
                      }}
                    />
                    <span className="desktop-search-closing-label" aria-hidden="true">
                      Search
                    </span>
                  </span>
                  <button part="button" type="button" className="desktop-search-close" aria-label="Close search" onClick={() => close()}>
                    <IconX part="button.icon" size={22} aria-hidden="true" />
                  </button>
                </div>
                <div ref={dropdown} className="desktop-search-dropdown" data-compact={bar.available < 340}>
                  <div className="desktop-search-discovery">
                    <SelectionGroup as="fieldset" aria-label="Search in">
                      <legend className="visually-hidden">Search in</legend>
                      {searchScopes
                        .filter(([value]) => value !== 'actions' || (query && (actionResults.length > 0 || scope === 'actions')))
                        .map(([value, label]) => (
                          <button
                            part="button"
                            type="button"
                            key={value}
                            aria-pressed={scope === value}
                            onClick={() => {
                              setScope(value);
                              input.current?.focus({ preventScroll: true });
                            }}
                          >
                            <span part="button.label" className="orbis-control-label">
                              {label}
                            </span>
                          </button>
                        ))}
                    </SelectionGroup>
                  </div>
                  <div
                    id="desktop-search-results"
                    className="desktop-search-results"
                    aria-busy={loadingStore || installed.isPending || (includeDocker && docker.isPending)}
                  >
                    {calculator ? (
                      <SearchCalculatorResult
                        result={calculator}
                        onCopy={() => void copyCalculation()}
                        onKeyDown={handleResultKeyDown}
                        message={copyFeedback.query === query ? copyFeedback.message : ''}
                      />
                    ) : null}
                    {presets.length > 0 ? <SearchPalette presets={presets} /> : null}
                    {groups
                      .filter((group) => group.items.length)
                      .map(({ name, items }) => (
                        <section part="section" className="desktop-search-group" key={name} aria-label={name}>
                          <h3 part="section.title">
                            {name}
                            <span>{items.length}</span>
                            {name === 'Installed apps' && !query && (installed.data?.installed.length ?? 0) > items.length ? (
                              <button part="button" type="button" className="desktop-search-browse" onClick={() => close('/apps')}>
                                Browse all apps
                              </button>
                            ) : null}
                          </h3>
                          <div part="list" className="desktop-search-grid">
                            {items.map((result) => {
                              const toggle = result.settingId ? toggles[result.settingId] : undefined;
                              return (
                                <div
                                  part="list.item"
                                  className="desktop-search-result"
                                  data-app-commands={result.commands ? true : undefined}
                                  key={result.id}
                                >
                                  <button
                                    data-search-result
                                    className="desktop-search-result-main"
                                    type="button"
                                    aria-label={`${result.label}${result.detail ? `, ${result.detail}` : ''}`}
                                    onKeyDown={handleResultKeyDown}
                                    onClick={() => activateResult(result)}
                                  >
                                    <span part="list.item.icon" className="desktop-search-result-icon">
                                      {result.icon}
                                    </span>
                                    <span className="desktop-search-result-text">
                                      <strong part="list.item.label">
                                        <WrapWords text={result.label} />
                                      </strong>
                                      {result.detail ? <small part="list.item.detail">{result.detail}</small> : null}
                                    </span>
                                  </button>
                                  {toggle ? (
                                    <div className="desktop-search-result-control">
                                      <Switch
                                        aria-label={result.label}
                                        checked={toggle.checked}
                                        aria-busy={toggle.pending || undefined}
                                        disabled={toggle.disabled}
                                        onCheckedChange={toggle.setChecked}
                                      />
                                    </div>
                                  ) : null}
                                  {result.managePath ? (
                                    <div className={result.commands ? 'desktop-search-app-tools' : 'desktop-search-result-control'}>
                                      {result.commands ? (
                                        <SearchAppCommandControls
                                          commands={result.commands}
                                          onCommand={requestAppCommand}
                                          onKeyDown={handleResultKeyDown}
                                          menuContainer={panelElement}
                                        />
                                      ) : null}
                                      <button
                                        part="button"
                                        type="button"
                                        className="desktop-search-result-manage"
                                        aria-label={`${result.label} app settings`}
                                        onClick={() => close(result.managePath)}
                                      >
                                        <IconSettings part="button.icon" size={20} aria-hidden="true" />
                                      </button>
                                    </div>
                                  ) : null}
                                  {result.actionLabel ? (
                                    <div className="desktop-search-result-control">
                                      <button
                                        part="button"
                                        type="button"
                                        className="desktop-search-result-action"
                                        onKeyDown={handleResultKeyDown}
                                        onClick={() => activateResult(result)}
                                      >
                                        {result.actionLabel}
                                      </button>
                                    </div>
                                  ) : null}
                                  {result.settingId ? <SearchSettingChoices settingId={result.settingId} onKeyDown={handleResultKeyDown} /> : null}
                                  {toggle?.error ? (
                                    <output className="desktop-search-result-feedback">
                                      <span>{toggle.error}</span>
                                      {toggle.retry ? (
                                        <button part="button" type="button" onClick={toggle.retry}>
                                          Retry
                                        </button>
                                      ) : null}
                                    </output>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        </section>
                      ))}
                    <div className="desktop-search-feedback" aria-live="polite">
                      {installed.isError ? (
                        <p>
                          Installed apps could not be loaded.{' '}
                          <button part="button" type="button" onClick={() => void installed.refetch()}>
                            Try again
                          </button>
                        </p>
                      ) : null}
                      {loadingStore ? <p>Searching the Store…</p> : null}
                      {searchingStore && !utilityQuery && query && debounced === query && catalogue.isError ? (
                        <p>
                          The Store could not be searched.{' '}
                          <button part="button" type="button" onClick={() => void catalogue.refetch()}>
                            Try again
                          </button>
                        </p>
                      ) : null}
                      {!calculator &&
                      !firstResult &&
                      presets.length === 0 &&
                      !loadingStore &&
                      !installed.isPending &&
                      !(includeDocker && docker.isPending) &&
                      !installed.isError &&
                      (!query || !catalogue.isError) ? (
                        <p>No matches for “{query}”. Try an app name or a section such as Updates.</p>
                      ) : null}
                    </div>
                  </div>
                  <footer className="desktop-search-footer">
                    <span>↑ ↓ to move{calculator?.copyValue ? ' · Enter to copy result' : calculator ? '' : ' · Enter to open'}</span>
                    <span>Esc to close</span>
                  </footer>
                </div>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        ) : null}
      </Dialog.Root>
      {appAction ? (
        <Suspense fallback={null}>
          <SearchAppActionDialog
            request={appAction}
            onClose={() => {
              setAppAction(null);
              trigger.current?.focus({ preventScroll: true });
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}
