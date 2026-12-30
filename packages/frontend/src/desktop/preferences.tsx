import { refusal } from '@/lib/dashboard-json';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { DesktopPreferencesContext as Context } from './preferences-context';
import { useLook } from '@/modules/themes/active-look';
import { applyAppearanceRuntime } from './appearance-runtime';
import { ownColourVariables, paintOwnColours, rememberOwnColours } from './own-colours';
import { isOwnColours, noOwnColours, type OwnColours } from '@runtipi/common/schemas/colour-presets';
import { askWhichColours, type ColoursKept, joinedChoice } from './colour-clash';
import { transitionAppearance } from './theme-motion';
import { MotionPreferences } from './motion-preferences';
import { createContext, useLayoutEffect, useContext, useEffect, useRef, useState, type PropsWithChildren, useMemo, useCallback } from 'react';
import { useUserContext } from '@/context/user-context';
import { changedFields, sameFields, savedInPieces } from './preference-fields';
import { PreferenceSaveQueue } from './preference-save-queue';
import { OperationStartupContext } from '@/components/startup/operation-startup';
import { publishServerAppearance, restoredPreferencesState } from './restore-readiness';
import { Button } from '@/components/ui/Button';
import { useStartupReady } from '@/components/startup/startup-boundary';
import { useLocation } from 'react-router';
import toast from 'react-hot-toast';
import { NoticeAction } from '@/components/notifications/notice-action';
import type { DesktopWindows, DesktopWindowId, DesktopWindowState } from '@runtipi/common/schemas/desktop-windows';
import type { WeatherPlace } from '@runtipi/common/schemas/weather';
import type { AppLaunchPreferences } from '@runtipi/common/schemas/app-launch';
import type { DesktopAppearance } from '@runtipi/common/schemas/desktop-appearance';
import {
  defaultAppLaunch,
  isAppLaunchPreferences,
  isDesktopAppearance,
  isDesktopWindows,
  normaliseDesktopAppearance,
  isWeatherPlace,
} from './preferences-validators';
import { useResolvedColourMode, readSystemColourMode, type ColourMode, type ResolvedColourMode } from './colour-mode';
import {
  desktopMaterialForMode,
  appearanceFromStored,
  preferenceStorageKey,
  preferenceCacheLimit,
  preferenceChangeEvent,
  appearanceCacheEvent,
} from './appearance-cache';
import { validHomePins } from './workspace-apps';
import { type DesktopWidget, validDesktopWidgets } from '@runtipi/common/schemas/desktop-widgets';
import { validDesktopIcons, type DesktopIcons } from './desktop-icons';
import {
  toolbarActionIds,
  validToolbarOrder,
  validWorkspaceLayout,
  workspaceCapabilities,
  unavailableWorkspaceCapabilities,
  preferencePayload,
  type ToolbarActionId,
  readHomeGrid,
  type HomeGrid,
  type WorkspaceLayout,
  type WorkspaceCapabilities,
} from './workspace-layout';
import {
  resolveWallpaperKey,
  themePresets,
  wallpaperColourOverrides,
  type ThemePreset,
  type WallpaperPresentationColours,
} from './wallpaper-presets';
import { validHiddenRecommendationCategories, type StoreRecommendationCategory } from '@/modules/app/components/store-discover/store-recommendations';
import { clientStatusHintEvent } from '@/components/recovery-progress/operation-status';
import { beginResetStartup } from '@/components/startup/reset-startup';

export const widgetIds = ['applications', 'activity', 'storage', 'attention'] as const;
export type WidgetId = (typeof widgetIds)[number];
export type WorkspacePreferences = {
  order: WidgetId[];
  hidden: WidgetId[];
  wide: WidgetId[];
  pinnedApps: string[];
  showAllApps: boolean;
  layout?: WorkspaceLayout;
  grid?: HomeGrid;
  desktopIcons?: DesktopIcons;
  /** Without a list the desktop of a theme shows the first ones. */
  desktopWidgets?: DesktopWidget[];
};

export type DesktopPreferences = {
  serverName: string;
  preset: ThemePreset;
  mode: ColourMode;
  density: 'comfortable' | 'compact';
  wallpaper: 'sandstone' | 'tidal' | 'canopy';
  wallpaperMode: 'theme' | 'custom';
  wallpaperPreset: ThemePreset | null;
  workspace: WorkspacePreferences;
  toolbarOrder?: ToolbarActionId[];
  windows: DesktopWindows;
  appLaunch: AppLaunchPreferences;
  showLogicalProcessors?: boolean;
  /** What Turn off and Restart in the box of a theme act on. Without it, Orbis alone. */
  powerControl?: 'orbis' | 'server';
  appearance: DesktopAppearance;
  colours: OwnColours;
  /** Where the weather in the top bar is from. Without a place there is none. */
  weather: WeatherPlace | null;
  showStoreRecommendations: boolean;
  hiddenStoreRecommendationCategories: StoreRecommendationCategory[];
};

export const defaultDesktopPreferences: DesktopPreferences = {
  serverName: 'Server',
  preset: 'frost',
  mode: 'dark',
  density: 'comfortable',
  wallpaper: 'sandstone',
  wallpaperMode: 'theme',
  wallpaperPreset: null,
  windows: {},
  appLaunch: defaultAppLaunch,
  showLogicalProcessors: true,
  appearance: normaliseDesktopAppearance(),
  colours: noOwnColours,
  weather: null,
  showStoreRecommendations: true,
  hiddenStoreRecommendationCategories: [],
  workspace: { order: [...widgetIds], hidden: [], wide: ['applications'], pinnedApps: [], showAllApps: false },
};
const STORAGE_KEY = preferenceStorageKey;

type StoredWorkspacePreferences = Omit<WorkspacePreferences, 'pinnedApps' | 'showAllApps'> &
  Partial<Pick<WorkspacePreferences, 'pinnedApps' | 'showAllApps'>>;
type StoredDesktopPreferences = Pick<DesktopPreferences, 'serverName' | 'preset' | 'density'> &
  Partial<Omit<DesktopPreferences, 'workspace' | 'appearance'>> & {
    workspace?: StoredWorkspacePreferences;
    appearance?: Partial<DesktopAppearance>;
  };

const isWidgetList = (value: unknown): value is WidgetId[] =>
  Array.isArray(value) && value.length <= widgetIds.length && new Set(value).size === value.length && value.every((item) => widgetIds.includes(item));

export const isWorkspacePreferences = (value: unknown): value is StoredWorkspacePreferences => {
  if (!value || typeof value !== 'object') return false;
  const workspace = value as Record<string, unknown>;
  return (
    isWidgetList(workspace.order) &&
    workspace.order.length === widgetIds.length &&
    isWidgetList(workspace.hidden) &&
    isWidgetList(workspace.wide) &&
    (workspace.showAllApps === undefined || typeof workspace.showAllApps === 'boolean') &&
    (workspace.pinnedApps === undefined || validHomePins(workspace.pinnedApps)) &&
    (workspace.layout === undefined || validWorkspaceLayout(workspace.layout)) &&
    (workspace.desktopIcons === undefined || validDesktopIcons(workspace.desktopIcons)) &&
    (workspace.desktopWidgets === undefined || validDesktopWidgets(workspace.desktopWidgets))
  );
};

export const isPreferences = (value: unknown): value is StoredDesktopPreferences => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.serverName === 'string' &&
    candidate.serverName.length >= 1 &&
    candidate.serverName.length <= 40 &&
    themePresets.some((preset) => preset === candidate.preset) &&
    (candidate.mode === undefined || ['light', 'dark', 'system'].includes(String(candidate.mode))) &&
    ['comfortable', 'compact'].includes(String(candidate.density)) &&
    (candidate.wallpaper === undefined || ['sandstone', 'tidal', 'canopy'].includes(String(candidate.wallpaper))) &&
    (candidate.wallpaperMode === undefined || ['theme', 'custom'].includes(String(candidate.wallpaperMode))) &&
    (candidate.wallpaperPreset === undefined ||
      candidate.wallpaperPreset === null ||
      themePresets.some((preset) => preset === candidate.wallpaperPreset)) &&
    (candidate.workspace === undefined || isWorkspacePreferences(candidate.workspace)) &&
    (candidate.toolbarOrder === undefined || validToolbarOrder(candidate.toolbarOrder)) &&
    (candidate.windows === undefined || isDesktopWindows(candidate.windows)) &&
    (candidate.appLaunch === undefined || isAppLaunchPreferences(candidate.appLaunch)) &&
    (candidate.showLogicalProcessors === undefined || typeof candidate.showLogicalProcessors === 'boolean') &&
    (candidate.powerControl === undefined || ['orbis', 'server'].includes(String(candidate.powerControl))) &&
    (candidate.showStoreRecommendations === undefined || typeof candidate.showStoreRecommendations === 'boolean') &&
    (candidate.hiddenStoreRecommendationCategories === undefined ||
      validHiddenRecommendationCategories(candidate.hiddenStoreRecommendationCategories)) &&
    (candidate.colours === undefined || isOwnColours(candidate.colours)) &&
    (candidate.weather === undefined || candidate.weather === null || isWeatherPlace(candidate.weather)) &&
    (candidate.appearance === undefined || isDesktopAppearance(candidate.appearance))
  );
};

export const normaliseWorkspace = (value: StoredWorkspacePreferences | undefined): WorkspacePreferences => {
  const grid = readHomeGrid(value?.grid);
  return {
    order: value?.order ?? [...widgetIds],
    hidden: value?.hidden ?? [],
    wide: value?.wide ?? ['applications'],
    pinnedApps: value?.pinnedApps ?? [],
    showAllApps: value?.showAllApps ?? false,
    ...(value?.layout && { layout: value.layout }),
    ...(grid && { grid }),
    ...(value?.desktopIcons && { desktopIcons: value.desktopIcons }),
    ...(value?.desktopWidgets && { desktopWidgets: value.desktopWidgets }),
  };
};

export const normalisePreferences = (value: StoredDesktopPreferences): DesktopPreferences => ({
  ...defaultDesktopPreferences,
  serverName: value.serverName,
  preset: value.preset,
  density: value.density,
  wallpaper: value.wallpaper ?? defaultDesktopPreferences.wallpaper,
  wallpaperMode: value.wallpaperMode ?? (value.wallpaperPreset || value.appearance?.wallpaperImage ? 'custom' : 'theme'),
  wallpaperPreset: value.wallpaperPreset ?? null,
  windows: value.windows ?? {},
  toolbarOrder: value.toolbarOrder ?? [...toolbarActionIds],
  appLaunch: value.appLaunch ?? defaultAppLaunch,
  showLogicalProcessors: value.showLogicalProcessors ?? true,
  ...(value.powerControl && { powerControl: value.powerControl }),
  showStoreRecommendations: value.showStoreRecommendations ?? true,
  hiddenStoreRecommendationCategories: value.hiddenStoreRecommendationCategories ?? [],
  appearance: normaliseDesktopAppearance(value.appearance),
  colours: value.colours ?? noOwnColours,
  weather: value.weather ?? null,
  mode: value.mode ?? (value.preset === 'graphite' ? 'dark' : 'system'),
  workspace: normaliseWorkspace(value.workspace),
});

function readPreferenceCache() {
  if (typeof window === 'undefined') return { preferences: defaultDesktopPreferences, available: true };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const value: unknown = raw && raw.length <= preferenceCacheLimit ? JSON.parse(raw) : null;
    const cachedAppearance = appearanceFromStored(value);
    return {
      preferences: isPreferences(value)
        ? normalisePreferences(value)
        : {
            ...defaultDesktopPreferences,
            ...cachedAppearance,
            colours: noOwnColours,
            appearance: normaliseDesktopAppearance(cachedAppearance.appearance),
          },
      available: true,
    };
  } catch {
    return { preferences: defaultDesktopPreferences, available: false };
  }
}

export const readCachedDesktopPreferences = () => readPreferenceCache().preferences;

export type PreferenceContext = {
  preferences: DesktopPreferences;
  resolvedMode: ResolvedColourMode;
  cacheAvailable: boolean;
  update: (value: Partial<DesktopPreferences>) => void;
  /**
   * `base` is what the server was last seen to hold, if that is newer than what this page knows. With the revision of its workspace
   * nothing is saved when somebody changed that since.
   */
  commit: (value: Partial<DesktopPreferences>, base?: Partial<DesktopPreferences>, workspaceRevision?: string) => Promise<void>;
  commitWallpaperChoice: (value: WallpaperChoicePatch) => Promise<void>;
  updateAppearance: (value: Partial<DesktopAppearance>) => void;
  displayedWallpaperColours: WallpaperPresentationColours | null;
  revealWallpaper: (colours: WallpaperPresentationColours | null) => void;
  wallpaperRevision: number;
  refreshWallpaper: () => void;
  updateWindow: (id: DesktopWindowId, value: DesktopWindowState) => void;
  reset: () => void;
  workspaceCapabilities?: WorkspaceCapabilities;
  syncState: 'local' | 'loading' | 'saving' | 'saved' | 'error';
  requiresOnboarding: boolean;
  onboardingOrigin: 'fresh' | 'runtipi';
  onboardingGeneration: string | null;
  completeOnboarding: (serverName: string, draft?: DesktopPreferences, capture?: () => Promise<boolean>) => Promise<void>;
  setPreview: (value: DesktopPreferences | null) => void;
  setWorkspaceLoading: (loading: boolean) => void;
};

type WallpaperChoicePatch = Partial<Pick<DesktopPreferences, 'wallpaper' | 'wallpaperMode' | 'wallpaperPreset'>> & {
  appearance?: Partial<DesktopAppearance>;
};

function savePayload(value: DesktopPreferences, capabilities: WorkspaceCapabilities) {
  const { wallpaperUnsplash: _selection, ...appearance } = value.appearance;
  return preferencePayload({ ...value, appearance }, capabilities);
}

const LOAD_NOTICE = 'desktop-preferences-load';
const COLOURS_REVISION = 'X-Orbis-Colours-Revision';

function onboardingStatus(value: unknown) {
  if (!value || typeof value !== 'object' || !('complete' in value) || typeof value.complete !== 'boolean') throw new Error('Invalid setup status');
  if ('generation' in value && (typeof value.generation !== 'string' || !/^[a-f0-9-]{36}$/.test(value.generation)))
    throw new Error('Invalid setup generation');
  return {
    complete: value.complete,
    generation: 'generation' in value ? (value.generation as string) : null,
    origin: 'entry' in value && value.entry === 'runtipi' ? ('runtipi' as const) : ('fresh' as const),
  };
}

let early: { promise: ReturnType<typeof loadServerPreferences>; at: number } | undefined;

export function clearEarlyServerPreferences() {
  early = undefined;
}

export async function readServerPreferencesEarly(signal?: AbortSignal) {
  early = undefined;
  if (signal?.aborted) return;
  const timeout = AbortSignal.timeout(3000);
  const promise = loadServerPreferences(signal ? AbortSignal.any([signal, timeout]) : timeout);
  const entry = { promise, at: Date.now() };
  early = entry;
  await promise.catch(() => {
    if (early === entry) early = undefined;
  });
}

async function readServerPreferences(signal: AbortSignal, allowEarly = false) {
  const ready = early;
  early = undefined;
  if (allowEarly && ready && Date.now() - ready.at < 5000) {
    try {
      return await ready.promise;
    } catch {
      // Fall through to the normal path where failures are reported.
    }
  }
  return loadServerPreferences(signal);
}
async function loadServerPreferences(signal: AbortSignal) {
  const [preferences, setup] = await Promise.all(
    ['/api/desktop-preferences', '/api/desktop-preferences/onboarding'].map(async (url) => {
      const response = await dashboardFetch(url, { credentials: 'include', cache: 'no-store', signal });
      if (!response.ok) throw new Error('Preference load failed');
      return { headers: response.headers, value: (await response.json()) as unknown };
    }),
  );
  if (!preferences || !setup || !isPreferences(preferences.value)) throw new Error('Invalid server preferences');
  const status = onboardingStatus(setup.value);
  const generation = preferences.headers.get('X-Orbis-Reset-Generation');
  if (generation !== null && generation !== (status.generation ?? 'none')) throw new Error('Preference generation changed');
  return {
    value: preferences.value,
    status,
    capabilities: preferences.headers.get('X-Orbis-Preference-Capabilities'),
    colours: preferences.headers.get(COLOURS_REVISION),
  };
}

function mergeAppearance(previous: DesktopAppearance, patch: Partial<DesktopAppearance>): DesktopAppearance {
  const next = { ...previous, ...patch };
  for (const key of ['lightMaterial', 'darkMaterial'] as const) {
    if (!patch[key]) continue;
    const mode = key === 'lightMaterial' ? 'light' : 'dark';
    next[key] = { ...desktopMaterialForMode(previous, mode), ...patch[key] };
  }
  return next;
}

export const DesktopPreferencesProvider = ({ children }: PropsWithChildren) => {
  const { isLoggedIn, sessionEpoch, sessionAbortSignal } = useUserContext();
  const { pathname } = useLocation();
  const startupOperation = useContext(OperationStartupContext);
  const [requiresFreshRestore] = useState(
    () => startupOperation === 'restore' || (typeof document !== 'undefined' && document.documentElement.dataset.orbisOperationBoot === 'restore'),
  );
  const [cache] = useState(readPreferenceCache);
  const [preferences, setPreferences] = useState(cache.preferences);
  const currentPreferences = useRef(preferences);
  /** What the server is known to hold. Only what differs from it is saved, so other windows and the assistant keep what they changed. */
  const serverPreferences = useRef(preferences);
  /** Which state of the chosen preset and the own presets `serverPreferences` holds. An older server does not say. */
  const coloursRevision = useRef<string | null>(null);
  /** Fields that the server took although its answer got lost. The next save names them again. */
  const unconfirmedFields = useRef<string[]>([]);
  /** A save without an answer. The server can hold either state of these fields until it is asked. */
  const unclear = useRef<{ value: DesktopPreferences; fields: string[] } | null>(null);
  const replacePreferences = useCallback((value: DesktopPreferences | ((previous: DesktopPreferences) => DesktopPreferences)) => {
    const next = typeof value === 'function' ? value(currentPreferences.current) : value;
    currentPreferences.current = next;
    setPreferences(next);
  }, []);
  const [preview, setPreview] = useState<DesktopPreferences | null>(null);
  const displayed = preview ?? preferences;
  const displayedWallpaper = resolveWallpaperKey(displayed);
  const [wallpaperRevision, setWallpaperRevision] = useState(0);
  const theme = useLook()?.theme;
  const mode = theme?.only ?? theme?.mode ?? displayed.mode;
  const resolvedMode = useResolvedColourMode(mode);
  const unpaint = useRef<(() => void) | undefined>(undefined);
  const [cacheAvailable, setCacheAvailable] = useState(cache.available);
  const [initialLoadComplete, setInitialLoadComplete] = useState(false);
  const [loadStateSession, setLoadStateSession] = useState<object | null>(null);
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const booting = isLoggedIn && (!initialLoadComplete || loadStateSession !== sessionEpoch || workspaceLoading);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [serverReady, setServerReady] = useState(false);
  const [capabilities, setCapabilities] = useState(unavailableWorkspaceCapabilities);
  const capabilityRef = useRef(capabilities);
  const acceptCapabilities = useCallback((header: string | null) => {
    capabilityRef.current = workspaceCapabilities(header);
    setCapabilities((current) => (JSON.stringify(current) === JSON.stringify(capabilityRef.current) ? current : capabilityRef.current));
  }, []);
  const restoreReadiness = restoredPreferencesState(requiresFreshRestore, isLoggedIn, serverReady, loadError);
  useStartupReady(!booting && restoreReadiness !== 'waiting' && !(isLoggedIn && ['/login', '/register', '/reset-password'].includes(pathname)));
  useLayoutEffect(() => {
    if (serverReady && isLoggedIn) publishServerAppearance(appearanceFromStored(preferences));
    else publishServerAppearance(null);
    if (requiresFreshRestore && isLoggedIn && !serverReady) document.documentElement.dataset.orbisFreshAppearance = 'restore';
    else document.documentElement.removeAttribute('data-orbis-fresh-appearance');
    return () => {
      publishServerAppearance(null);
      document.documentElement.removeAttribute('data-orbis-fresh-appearance');
    };
  }, [serverReady, isLoggedIn, requiresFreshRestore, preferences]);
  const [requiresOnboarding, setRequiresOnboarding] = useState(true);
  const [onboardingOrigin, setOnboardingOrigin] = useState<'fresh' | 'runtipi'>('fresh');
  const [onboardingGeneration, setOnboardingGeneration] = useState<string | null>(null);
  const [presentedWallpaper, setPresentedWallpaper] = useState<{
    session: object;
    generation: string | null;
    colours: WallpaperPresentationColours | null;
  } | null>(null);
  const presentation =
    presentedWallpaper?.session === sessionEpoch && presentedWallpaper.generation === onboardingGeneration ? presentedWallpaper : null;
  const displayedWallpaperColours = presentation?.colours ?? null;
  const automaticColours = !theme?.decides.has('palette') && displayed.appearance.wallpaperColours && !preview ? displayedWallpaperColours : null;
  const completingSetup = useRef(false);
  const [syncState, setSyncState] = useState<PreferenceContext['syncState']>('local');
  const appearancePainted = useRef(false);
  const paintedTheme = useRef<string | undefined>(undefined);
  const remoteRefresh = useRef<(() => void) | null>(null);
  const revision = useRef(0);
  const fieldEdits = useRef(new Map<keyof DesktopPreferences, number>());
  const acknowledgedRevision = useRef(0);
  const resetGeneration = useRef<string | null | undefined>(undefined);
  const saveQueue = useMemo(() => new PreferenceSaveQueue(sessionAbortSignal), [sessionAbortSignal]);
  const currentSession = useRef(sessionEpoch);
  currentSession.current = sessionEpoch;
  const loadedSession = useRef<object | null>(null);
  const mounted = useRef(true);
  const isCurrentSession = useCallback(
    () => mounted.current && currentSession.current === sessionEpoch && !sessionAbortSignal.aborted,
    [sessionEpoch, sessionAbortSignal],
  );
  const canEdit = () => mounted.current && currentSession.current === sessionEpoch && (!isLoggedIn || !sessionAbortSignal.aborted);
  const canSave = useCallback(
    () => isCurrentSession() && isLoggedIn && loadedSession.current === sessionEpoch && resetGeneration.current !== undefined,
    [isCurrentSession, isLoggedIn, sessionEpoch],
  );
  const acceptServerPreferences = useCallback((value: DesktopPreferences, colours: string | null) => {
    serverPreferences.current = value;
    coloursRevision.current = colours;
    unconfirmedFields.current = [];
    unclear.current = null;
  }, []);
  const askServer = useCallback(async () => {
    const { value, colours } = await loadServerPreferences(AbortSignal.any([sessionAbortSignal, AbortSignal.timeout(10_000)])).catch(() => {
      throw new Error('Orbis did not answer. Try again.');
    });
    return { value: normalisePreferences(value), colours };
  }, [sessionAbortSignal]);
  const acceptServerColours = useCallback(({ preset, colours }: DesktopPreferences, revision: string | null) => {
    serverPreferences.current = { ...serverPreferences.current, preset, colours };
    coloursRevision.current = revision;
  }, []);
  const settleUnclear = useCallback(async () => {
    const sent = unclear.current;
    if (!sent) return;
    const { value, colours } = await askServer();
    if (sent !== unclear.current) return;
    unconfirmedFields.current = sameFields(sent.fields, sent.value, value);
    if (sameFields(['preset', 'colours'], sent.value, value).length === 2) acceptServerColours(value, colours);
    unclear.current = null;
  }, [askServer, acceptServerColours]);
  const recordEdits = useCallback((keys: string[]) => {
    revision.current += 1;
    for (const key of keys) fieldEdits.current.set(key as keyof DesktopPreferences, revision.current);
  }, []);
  /** Puts what was changed here on top of what somebody else saved meanwhile, and shows both. */
  const joinColours = useCallback(
    async (mine: DesktopPreferences) => {
      const start = serverPreferences.current;
      const { value: theirs, colours } = await askServer();
      if (colours === coloursRevision.current) return null;
      const { shown, clashes, kept } = joinedChoice(start, mine, theirs);
      const show = (from: ColoursKept, to: ColoursKept) => replacePreferences((now) => ({ ...now, ...joinedChoice(from, now, to).kept }));
      acceptServerColours(theirs, colours);
      show(mine, shown);
      if (clashes.length)
        askWhichColours(clashes, () => {
          if (!isCurrentSession()) return;
          recordEdits(['preset', 'colours']);
          replacePreferences((now) => ({ ...now, ...joinedChoice(shown, kept, now).kept }));
        });
      return { ...mine, ...shown };
    },
    [askServer, acceptServerColours, isCurrentSession, recordEdits, replacePreferences],
  );
  const putPreferences = useCallback(
    async (
      value: DesktopPreferences,
      generation: string | null | undefined,
      options: { keepalive?: boolean; fields?: string[]; whole?: boolean | undefined; workspaceRevision?: string | undefined } = {},
    ) => {
      const named = options.fields && [...options.fields, ...unconfirmedFields.current];
      const hasColours = !named || named.includes('preset') || named.includes('colours');
      let next = value;
      for (let attempt = 0; ; attempt++) {
        const colours = hasColours ? coloursRevision.current : null;
        const fields = named && [...new Set([...named, ...(colours ? ['preset', 'colours'] : [])])];
        const sent = { value: next, fields: fields ?? changedFields(next, serverPreferences.current) };
        unclear.current = sent;
        const response = await dashboardFetch('/api/desktop-preferences', {
          method: 'PUT',
          credentials: 'include',
          keepalive: options.keepalive,
          signal: AbortSignal.any([sessionAbortSignal, AbortSignal.timeout(20_000)]),
          headers: {
            'Content-Type': 'application/json',
            'X-Orbis-Reset-Generation': generation ?? 'none',
            ...(fields && { 'X-Orbis-Preference-Fields': fields.join(' ') || 'none' }),
            ...(options.whole && { 'X-Orbis-Preference-Reset': 'all' }),
            ...(options.workspaceRevision && { 'X-Orbis-Workspace-Revision': options.workspaceRevision }),
            ...(colours && { [COLOURS_REVISION]: colours }),
          },
          body: JSON.stringify(savePayload(next, capabilityRef.current)),
        });
        const isMine = sent === unclear.current && generation === resetGeneration.current;
        if (isMine && response.ok) acceptServerPreferences(next, response.headers.get(COLOURS_REVISION));
        else if (isMine && response.status < 500) unclear.current = null;
        const joined = isMine && response.status === 412 && colours && attempt < 3 ? await joinColours(next) : null;
        if (!joined) return response;
        next = joined;
      }
    },
    [acceptServerPreferences, joinColours, sessionAbortSignal],
  );
  const requireUnchanged = (session: boolean, generation: string | null | undefined, subject: string) => {
    if (!session) throw new Error('Your session changed. Reload your settings before saving.');
    if (generation !== resetGeneration.current) throw new Error(`Orbis was reset. Reload ${subject} before saving.`);
  };
  const revealWallpaper = useCallback(
    (colours: WallpaperPresentationColours | null) => {
      if (currentSession.current !== sessionEpoch || resetGeneration.current !== onboardingGeneration) return;
      setPresentedWallpaper((previous) => {
        if (
          previous?.session === sessionEpoch &&
          previous.generation === onboardingGeneration &&
          previous.colours?.themeColour === colours?.themeColour &&
          previous.colours?.accent === colours?.accent &&
          previous.colours?.preset === colours?.preset
        ) {
          return previous;
        }
        return { session: sessionEpoch, generation: onboardingGeneration, colours };
      });
    },
    [onboardingGeneration, sessionEpoch],
  );

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    currentSession.current = sessionEpoch;
    loadedSession.current = null;
    completingSetup.current = false;
    revision.current = 0;
    fieldEdits.current.clear();
    acknowledgedRevision.current = 0;
    coloursRevision.current = null;
    unconfirmedFields.current = [];
    unclear.current = null;
    resetGeneration.current = undefined;
    setServerReady(false);
    capabilityRef.current = unavailableWorkspaceCapabilities;
    setCapabilities(unavailableWorkspaceCapabilities);
    setInitialLoadComplete(false);
    setPreview(null);
  }, [sessionEpoch]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const effectiveMode = mode === 'system' ? readSystemColourMode() : resolvedMode;
    const apply = () => {
      root.dataset.desktopPreset = automaticColours?.preset ?? displayed.preset;
      root.dataset.desktopMode = effectiveMode;
      root.dataset.desktopWallpaper = displayedWallpaper;
      root.dataset.desktopLocalWallpaper = String(displayed.wallpaperMode === 'custom' && Boolean(displayed.appearance.wallpaperImage));
      root.dataset.orbisAppearanceReady = 'true';
      unpaint.current?.();
      paintOwnColours(
        root,
        automaticColours || theme?.decides.has('palette')
          ? {}
          : ownColourVariables({
              preset: displayed.preset,
              colours: displayed.colours,
              wallpaperMode: theme?.decides.has('wallpaper') ? 'custom' : displayed.wallpaperMode,
            })?.[effectiveMode],
      );
      unpaint.current = theme?.paint(root);
      const colours = wallpaperColourOverrides(automaticColours);
      const personal = { ...displayed.appearance, ...desktopMaterialForMode(displayed.appearance, effectiveMode), ...colours };
      applyAppearanceRuntime(theme ? theme.appearance(personal) : personal, effectiveMode);
      if (theme?.motion && root.dataset.orbisMotion === 'full') root.dataset.orbisMotion = 'theme';
    };
    transitionAppearance(
      apply,
      // A mode switch blends the whole workspace, including wallpaper-derived colours. Two looks never blend.
      appearancePainted.current &&
        root.dataset.orbisSetup === undefined &&
        paintedTheme.current === theme?.name &&
        (root.dataset.desktopMode !== effectiveMode || !automaticColours),
      JSON.stringify([
        effectiveMode,
        displayed.preset,
        displayed.colours,
        displayed.appearance,
        displayedWallpaper,
        displayed.wallpaperMode,
        automaticColours,
        theme?.identity,
      ]),
      effectiveMode,
      automaticColours?.preset ?? displayed.preset,
    );
    appearancePainted.current = true;
    paintedTheme.current = theme?.name;
    const queries = ['(prefers-reduced-motion: reduce)', '(prefers-reduced-transparency: reduce)'].flatMap((query) => {
      try {
        return [window.matchMedia(query)];
      } catch {
        return [];
      }
    });
    for (const query of queries) query.addEventListener('change', apply);
    return () => {
      for (const query of queries) query.removeEventListener('change', apply);
    };
  }, [
    displayed.appearance,
    displayed.preset,
    displayed.colours,
    displayedWallpaper,
    mode,
    theme,
    displayed.wallpaperMode,
    resolvedMode,
    automaticColours,
  ]);

  useEffect(() => {
    if (isLoggedIn && (!initialLoadComplete || loadStateSession !== sessionEpoch)) return;
    try {
      const stored = JSON.stringify(preferences);
      localStorage.setItem(STORAGE_KEY, stored);
      rememberOwnColours(preferences);
      setCacheAvailable(localStorage.getItem(STORAGE_KEY) === stored);
      window.dispatchEvent(new Event(appearanceCacheEvent));
    } catch {
      setCacheAvailable(false);
    }
  }, [initialLoadComplete, isLoggedIn, preferences, loadStateSession, sessionEpoch]);

  useEffect(() => {
    if (!isLoggedIn || sessionAbortSignal.aborted) {
      clearEarlyServerPreferences();
      setServerReady(false);
      setRequiresOnboarding(true);
      setOnboardingOrigin('fresh');
      setOnboardingGeneration(null);
      setSyncState('local');
      setInitialLoadComplete(false);
      setLoadAttempt(0);
      setLoadError(false);
      return;
    }
    const controller = new AbortController();
    let disposed = false;
    const timer = window.setTimeout(() => controller.abort(), 10000);
    const loadRevision = revision.current;
    const canReplace = loadAttempt === 0 || acknowledgedRevision.current === loadRevision;
    setSyncState('loading');
    setLoadError(false);
    readServerPreferences(AbortSignal.any([controller.signal, sessionAbortSignal]), loadAttempt === 0 && !requiresFreshRestore)
      .then(({ value, status, capabilities, colours }) => {
        if (disposed || controller.signal.aborted || !isCurrentSession()) return;
        if (revision.current === loadRevision && canReplace) {
          acknowledgedRevision.current = loadRevision;
          const next = normalisePreferences(value);
          acceptServerPreferences(next, colours);
          replacePreferences(next);
        } else if (colours) coloursRevision.current ??= 'unknown';
        acceptCapabilities(capabilities);
        loadedSession.current = sessionEpoch;
        resetGeneration.current = status.generation;
        setServerReady(true);
        setRequiresOnboarding(!status.complete);
        setOnboardingGeneration(status.generation);
        setOnboardingOrigin(status.origin);
        setSyncState(acknowledgedRevision.current === revision.current ? 'saved' : 'saving');
      })
      .catch(() => {
        if (!disposed && isCurrentSession()) {
          setLoadError(true);
          setSyncState('error');
        }
      })
      .finally(() => {
        window.clearTimeout(timer);
        if (!disposed && isCurrentSession()) {
          setLoadStateSession(sessionEpoch);
          setInitialLoadComplete(true);
        }
      });
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    isLoggedIn,
    loadAttempt,
    sessionEpoch,
    sessionAbortSignal,
    isCurrentSession,
    replacePreferences,
    acceptServerPreferences,
    acceptCapabilities,
    requiresFreshRestore,
  ]);

  useEffect(() => {
    if (!canSave() || !serverReady) return;
    let disposed = false;
    let reading = false;
    let waiting = false;
    const controller = new AbortController();
    const refresh = async () => {
      if (disposed || !canSave()) return;
      if (reading) {
        waiting = true;
        return;
      }
      reading = true;
      waiting = false;
      const currentRevision = revision.current;
      try {
        const { value, status, capabilities, colours } = await readServerPreferences(
          AbortSignal.any([controller.signal, sessionAbortSignal, AbortSignal.timeout(10_000)]),
        );
        if (!disposed && canSave()) {
          acceptCapabilities(capabilities);
          const reset = resetGeneration.current !== status.generation;
          if (reset) {
            beginResetStartup('accepted');
            resetGeneration.current = status.generation;
            revision.current++;
            acknowledgedRevision.current = revision.current;
            fieldEdits.current.clear();
            completingSetup.current = false;
            setPreview(null);
            setWallpaperRevision((previous) => previous + 1);
            setSyncState('saved');
            window.dispatchEvent(new Event(clientStatusHintEvent));
          }
          setRequiresOnboarding(!status.complete);
          setOnboardingGeneration(status.generation);
          setOnboardingOrigin(status.origin);
          if (reset || (revision.current === currentRevision && acknowledgedRevision.current === currentRevision)) {
            const next = normalisePreferences(value);
            acceptServerPreferences(next, colours);
            replacePreferences((previous) => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next));
          }
        }
      } catch {
        // The saved browser appearance remains available while the server reconnects.
      } finally {
        reading = false;
        if (waiting && revision.current === acknowledgedRevision.current) void refresh();
      }
    };
    const changed = () => {
      void refresh();
    };
    const focus = () => {
      if (document.visibilityState === 'visible') changed();
    };
    for (const event of ['focus', 'online', 'pageshow']) window.addEventListener(event, focus);
    document.addEventListener('visibilitychange', focus);
    window.addEventListener(preferenceChangeEvent, changed);
    remoteRefresh.current = refresh;
    return () => {
      disposed = true;
      controller.abort();
      for (const event of ['focus', 'online', 'pageshow']) window.removeEventListener(event, focus);
      document.removeEventListener('visibilitychange', focus);
      window.removeEventListener(preferenceChangeEvent, changed);
      if (remoteRefresh.current === refresh) remoteRefresh.current = null;
    };
  }, [serverReady, sessionAbortSignal, canSave, replacePreferences, acceptServerPreferences, acceptCapabilities]);

  useEffect(() => {
    if (isLoggedIn) return;
    const stored = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY || currentSession.current !== sessionEpoch) return;
      replacePreferences(readCachedDesktopPreferences());
    };
    window.addEventListener('storage', stored);
    return () => window.removeEventListener('storage', stored);
  }, [isLoggedIn, replacePreferences, sessionEpoch]);

  useEffect(() => {
    if (loadError) {
      toast.error(
        <>
          <p>
            {requiresFreshRestore
              ? 'Restored appearance could not be loaded. Retry before opening Home.'
              : 'Appearance could not be loaded. Using this browser’s settings.'}
          </p>
          <NoticeAction
            onClick={() => {
              const target =
                document.querySelector<HTMLElement>('.desktop-search-trigger, .bar-field, .desktop-auth input') ??
                document.querySelector<HTMLElement>('#root button:not([disabled]), #root a[href]') ??
                document.getElementById('root');
              target?.focus({ preventScroll: true });
              toast.dismiss(LOAD_NOTICE);
              setLoadAttempt((previous) => previous + 1);
            }}
          >
            Retry
          </NoticeAction>
        </>,
        { id: LOAD_NOTICE, duration: Number.POSITIVE_INFINITY },
      );
    }
    return () => toast.dismiss(LOAD_NOTICE);
  }, [loadError, requiresFreshRestore]);

  useEffect(() => {
    if (preferences !== currentPreferences.current || !canSave() || !serverReady || acknowledgedRevision.current === revision.current) return;
    let superseded = false;
    const saveRevision = revision.current;
    const generation = resetGeneration.current;
    setSyncState('saving');
    const timer = window.setTimeout(() => {
      const save = async () => {
        const stale = () => superseded || !canSave() || saveRevision !== revision.current || generation !== resetGeneration.current;
        if (stale()) return;
        try {
          await settleUnclear();
          if (stale()) return;
          const next = currentPreferences.current;
          const response = await putPreferences(next, generation, { keepalive: true, fields: changedFields(next, serverPreferences.current) });
          if (!isCurrentSession()) return;
          if (generation !== resetGeneration.current) return;
          if (!response.ok) throw new Error('Preference save failed');
          acknowledgedRevision.current = saveRevision;
          if (!superseded && revision.current === saveRevision) setSyncState('saved');
          remoteRefresh.current?.();
        } catch {
          if (isCurrentSession() && !superseded && revision.current === saveRevision) setSyncState('error');
        }
      };
      void saveQueue.enqueue(save).catch(() => undefined);
    }, 300);
    return () => {
      superseded = true;
      window.clearTimeout(timer);
    };
  }, [preferences, serverReady, saveQueue, canSave, isCurrentSession, putPreferences, settleUnclear]);

  const edited = (keys: string[]) => {
    recordEdits(keys);
    setSyncState(isLoggedIn ? (serverReady ? 'saving' : syncState === 'loading' ? 'loading' : 'error') : 'local');
  };

  const update = (value: Partial<DesktopPreferences>) => {
    if (!canEdit() || completingSetup.current) return;
    if (!isPreferences({ ...currentPreferences.current, ...value })) return;
    edited(Object.keys(value));
    replacePreferences((previous) => {
      const next = { ...previous, ...value };
      if (value.appearance) next.appearance = { ...value.appearance, wallpaperUnsplash: previous.appearance.wallpaperUnsplash };
      return isPreferences(next) ? next : previous;
    });
  };

  const commitPatch = async (
    makePatch: (current: DesktopPreferences) => Partial<DesktopPreferences>,
    {
      base,
      whole,
      workspaceRevision,
    }: { base?: Partial<DesktopPreferences> | undefined; whole?: boolean; workspaceRevision?: string | undefined } = {},
  ) => {
    if (!canSave() || !serverReady || completingSetup.current) throw new Error('These settings cannot be saved yet. Try again.');
    const expectedRevision = revision.current;
    const generation = resetGeneration.current;
    setSyncState('saving');
    const write = async () => {
      requireUnchanged(canSave(), generation, 'your settings');
      await settleUnclear();
      requireUnchanged(canSave(), generation, 'your settings');
      if (revision.current !== expectedRevision) throw new Error('Settings changed while saving. Try again.');
      const baseline = currentPreferences.current;
      const submittedFieldEdits = new Map(fieldEdits.current);
      const value = makePatch(baseline);
      const next = { ...baseline, ...value };
      if (!isPreferences(next)) throw new Error('Invalid settings. Try again.');
      const plain = Object.keys(value).filter((key) => !savedInPieces(key));
      const fields = [...new Set([...plain, ...changedFields(next, { ...serverPreferences.current, ...base })])];
      const response = await putPreferences(next, generation, { ...(!whole && { fields }), whole, workspaceRevision });
      if (!response.ok) throw await refusal(response, 'The settings could not be saved. Try again.');
      if (typeof value.showLogicalProcessors === 'boolean') {
        const saved: unknown = await response.json();
        if (!isPreferences(saved)) throw new Error('The saved preferences could not be verified.');
        if (saved.showLogicalProcessors !== value.showLogicalProcessors) throw new Error('The server did not save the logical processor setting.');
      }
      requireUnchanged(isCurrentSession(), generation, 'your settings');
      const unchanged = revision.current === expectedRevision;
      revision.current++;
      if (unchanged) acknowledgedRevision.current = revision.current;
      replacePreferences((previous) => {
        const patch = Object.fromEntries(
          Object.entries(value).filter(
            ([key]) => fieldEdits.current.get(key as keyof DesktopPreferences) === submittedFieldEdits.get(key as keyof DesktopPreferences),
          ),
        );
        const updated = { ...previous, ...patch };
        for (const key of ['preset', 'colours'] as const) if (key in patch) Object.assign(updated, { [key]: serverPreferences.current[key] });
        if (value.appearance) {
          updated.appearance = {
            ...updated.appearance,
            wallpaperUnsplash: previous.appearance.wallpaperUnsplash,
          };
        }
        return updated;
      });
      setSyncState(unchanged ? 'saved' : 'saving');
      remoteRefresh.current?.();
    };
    try {
      await saveQueue.enqueue(write);
    } catch (error) {
      if (isCurrentSession() && generation === resetGeneration.current) setSyncState('error');
      throw error;
    }
  };

  const commit: PreferenceContext['commit'] = (value, base, workspaceRevision) => commitPatch(() => value, { base, workspaceRevision });
  const commitWallpaperChoice = ({ appearance, ...value }: WallpaperChoicePatch) =>
    commitPatch((baseline) => ({ ...value, appearance: { ...baseline.appearance, ...appearance } }));

  const reset = () => {
    const clean = ({ colours }: DesktopPreferences) => ({
      ...defaultDesktopPreferences,
      workspace: { ...defaultDesktopPreferences.workspace },
      colours: { chosen: null, presets: colours.presets },
    });
    if (!canEdit() || completingSetup.current) return;
    if (canSave() && serverReady) {
      void commitPatch(clean, { whole: true }).catch(() => undefined);
      return;
    }
    edited(Object.keys(defaultDesktopPreferences));
    replacePreferences(clean);
  };

  const updateAppearance = (value: Partial<DesktopAppearance>) => {
    if (!canEdit() || completingSetup.current || !isDesktopAppearance(value)) return;
    edited(['appearance']);
    const { wallpaperUnsplash: _selection, ...appearance } = value;
    replacePreferences((previous) => ({ ...previous, appearance: mergeAppearance(previous.appearance, appearance) }));
  };

  const updateWindow = (id: DesktopWindowId, value: DesktopWindowState) => {
    if (!canEdit() || completingSetup.current) return;
    if (!isDesktopWindows({ [id]: value })) return;
    edited(['windows']);
    replacePreferences((previous) => ({ ...previous, windows: { ...previous.windows, [id]: value } }));
  };

  const completeOnboarding = async (serverName: string, draft = currentPreferences.current, capture?: () => Promise<boolean>) => {
    const next = { ...draft, serverName: serverName.trim() };
    if (!canSave() || !serverReady || !isPreferences(next) || completingSetup.current) throw new Error('Setup cannot be saved yet. Try again.');
    completingSetup.current = true;
    const generation = resetGeneration.current;
    const saveRevision = ++revision.current;
    setSyncState('saving');
    const save = async () => {
      requireUnchanged(canSave(), generation, 'setup');
      const saved = await putPreferences(next, generation);
      requireUnchanged(isCurrentSession(), generation, 'setup');
      if (!saved.ok) throw new Error('Server settings could not be saved. Try again.');
      const captureCompletedSetup = capture ? await capture() : false;
      requireUnchanged(isCurrentSession(), generation, 'setup');
      const completed = await dashboardFetch('/api/desktop-preferences/onboarding', {
        method: captureCompletedSetup ? 'GET' : 'POST',
        credentials: 'include',
        signal: AbortSignal.any([sessionAbortSignal, AbortSignal.timeout(20_000)]),
        headers: { 'X-Orbis-Reset-Generation': generation ?? 'none' },
      });
      if (!completed.ok || (await completed.json()).complete !== true) throw new Error('Setup could not be completed.');
      requireUnchanged(isCurrentSession(), generation, 'setup');
      acknowledgedRevision.current = saveRevision;
      replacePreferences(next);
      setPreview(null);
      setRequiresOnboarding(false);
      setSyncState('saved');
    };
    try {
      await saveQueue.enqueue(save);
    } catch (error) {
      if (isCurrentSession() && generation === resetGeneration.current) setSyncState('error');
      throw error;
    } finally {
      if (isCurrentSession() && generation === resetGeneration.current) completingSetup.current = false;
    }
  };

  const display = useMemo(() => ({ preferences, resolvedMode }), [preferences, resolvedMode]);
  return (
    <Context.Provider
      value={{
        preferences,
        resolvedMode,
        cacheAvailable,
        update,
        commit,
        commitWallpaperChoice,
        updateAppearance,
        displayedWallpaperColours,
        revealWallpaper,
        wallpaperRevision,
        refreshWallpaper: () => setWallpaperRevision((value) => value + 1),
        updateWindow,
        reset,
        workspaceCapabilities: capabilities,
        syncState,
        requiresOnboarding,
        onboardingOrigin,
        onboardingGeneration,
        completeOnboarding,
        setPreview,
        setWorkspaceLoading,
      }}
    >
      <MotionPreferences reduced={displayed.appearance.motion === 'reduced' || displayed.appearance.lowEffects || Boolean(theme?.motion)}>
        {(isLoggedIn && (!initialLoadComplete || loadStateSession !== sessionEpoch)) || restoreReadiness === 'waiting' ? null : restoreReadiness ===
          'error' ? (
          <section
            role="alert"
            style={{
              minHeight: '100svh',
              display: 'grid',
              placeContent: 'center',
              gap: 16,
              padding: 24,
              background: 'var(--desktop-surface)',
              color: 'var(--desktop-ink)',
            }}
          >
            <h1>Restored appearance is unavailable</h1>
            <p>Home will open after this server’s settings can be verified.</p>
            <Button onClick={() => setLoadAttempt((value) => value + 1)}>Retry</Button>
          </section>
        ) : (
          <DisplayContext.Provider value={display}>{children}</DisplayContext.Provider>
        )}
      </MotionPreferences>
    </Context.Provider>
  );
};

export const DisplayContext = createContext<Pick<PreferenceContext, 'preferences' | 'resolvedMode'> | null>(null);
export const useDesktopDisplay = () => {
  const display = useContext(DisplayContext);
  if (!display) throw new Error('DesktopPreferencesProvider is missing');
  return display;
};

export const useDesktopPreferences = () => {
  const context = useContext(Context);
  if (!context) throw new Error('DesktopPreferencesProvider is missing');
  return context;
};

export function DesktopPreferencesPreview({
  value,
  onChange,
  children,
}: PropsWithChildren<{ value: DesktopPreferences; onChange: (value: DesktopPreferences) => void }>) {
  const parent = useDesktopPreferences();
  const resolvedMode = useResolvedColourMode(value.mode);
  const display = useMemo(() => ({ preferences: value, resolvedMode }), [value, resolvedMode]);
  useLayoutEffect(() => parent.setPreview(value), [parent.setPreview, value]);
  useLayoutEffect(() => () => parent.setPreview(null), [parent.setPreview]);
  return (
    <Context.Provider
      value={{
        ...parent,
        preferences: value,
        resolvedMode,
        update: (patch) => onChange({ ...value, ...patch }),
        commit: async (patch) => onChange({ ...value, ...patch }),
        updateAppearance: (patch) => onChange({ ...value, appearance: mergeAppearance(value.appearance, patch) }),
      }}
    >
      <DisplayContext.Provider value={display}>{children}</DisplayContext.Provider>
    </Context.Provider>
  );
}
