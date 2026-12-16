import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { DesktopPreferencesContext as Context } from './preferences-context';
import { useThemePack } from '@/modules/theme-packs/use-theme-pack';
import { applyThemePackRuntime, themePackAppearance } from '@/modules/theme-packs/theme-pack-runtime';
import { applyFrameworkShellPalette, type FrameworkShellAppearance } from '@/modules/theme-packs/framework-shell-palette';
import '@/modules/theme-packs/theme-pack-runtime.css';
import { applyAppearanceRuntime } from './appearance-runtime';
import { transitionAppearance } from './theme-motion';
import { MotionPreferences } from './motion-preferences';
import { createContext, useLayoutEffect, useContext, useEffect, useRef, useState, type PropsWithChildren, useMemo, useCallback } from 'react';
import { useUserContext } from '@/context/user-context';
import { PreferenceSaveQueue } from './preference-save-queue';
import { OperationStartupContext } from '@/components/startup/operation-startup';
import { publishServerAppearance, restoredPreferencesState } from './restore-readiness';
import { Button } from '@/components/ui/Button';
import { useStartupReady } from '@/components/startup/startup-boundary';
import { useLocation } from 'react-router';
import toast from 'react-hot-toast';
import { desktopWindowsSchema, type DesktopWindows, type DesktopWindowId, type DesktopWindowState } from '@runtipi/common/schemas/desktop-windows';
import { appLaunchSchema, defaultAppLaunch, type AppLaunchPreferences } from '@runtipi/common/schemas/app-launch';
import { desktopAppearanceSchema, normaliseDesktopAppearance, type DesktopAppearance } from '@runtipi/common/schemas/desktop-appearance';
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
import {
  toolbarActionIds,
  validToolbarOrder,
  validWorkspaceLayout,
  workspaceCapabilities,
  unavailableWorkspaceCapabilities,
  preferencePayload,
  type ToolbarActionId,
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
import { themePacksChanged } from '@/modules/theme-packs/theme-packs-api';

export const widgetIds = ['applications', 'activity', 'storage', 'attention'] as const;
export type WidgetId = (typeof widgetIds)[number];
export type WorkspacePreferences = {
  order: WidgetId[];
  hidden: WidgetId[];
  wide: WidgetId[];
  pinnedApps: string[];
  showAllApps: boolean;
  layout?: WorkspaceLayout;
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
  appearance: DesktopAppearance;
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
  showStoreRecommendations: true,
  hiddenStoreRecommendationCategories: [],
  workspace: { order: [...widgetIds], hidden: [], wide: ['applications'], pinnedApps: [], showAllApps: false },
};
const STORAGE_KEY = preferenceStorageKey;

type StoredWorkspacePreferences = Omit<WorkspacePreferences, 'pinnedApps' | 'showAllApps'> &
  Partial<Pick<WorkspacePreferences, 'pinnedApps' | 'showAllApps'>>;
type StoredDesktopPreferences = Omit<
  DesktopPreferences,
  | 'mode'
  | 'wallpaper'
  | 'workspace'
  | 'windows'
  | 'appearance'
  | 'appLaunch'
  | 'wallpaperMode'
  | 'wallpaperPreset'
  | 'showStoreRecommendations'
  | 'hiddenStoreRecommendationCategories'
> &
  Partial<
    Pick<
      DesktopPreferences,
      | 'mode'
      | 'wallpaper'
      | 'windows'
      | 'appLaunch'
      | 'wallpaperMode'
      | 'wallpaperPreset'
      | 'showStoreRecommendations'
      | 'hiddenStoreRecommendationCategories'
    >
  > & {
    workspace?: StoredWorkspacePreferences;
    appearance?: typeof desktopAppearanceSchema.infer;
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
    (workspace.layout === undefined || validWorkspaceLayout(workspace.layout))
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
    (candidate.windows === undefined || desktopWindowsSchema.allows(candidate.windows)) &&
    (candidate.appLaunch === undefined || appLaunchSchema.allows(candidate.appLaunch)) &&
    (candidate.showLogicalProcessors === undefined || typeof candidate.showLogicalProcessors === 'boolean') &&
    (candidate.showStoreRecommendations === undefined || typeof candidate.showStoreRecommendations === 'boolean') &&
    (candidate.hiddenStoreRecommendationCategories === undefined ||
      validHiddenRecommendationCategories(candidate.hiddenStoreRecommendationCategories)) &&
    (candidate.appearance === undefined || desktopAppearanceSchema.allows(candidate.appearance))
  );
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
  showStoreRecommendations: value.showStoreRecommendations ?? true,
  hiddenStoreRecommendationCategories: value.hiddenStoreRecommendationCategories ?? [],
  appearance: normaliseDesktopAppearance(value.appearance),
  mode: value.mode ?? (value.preset === 'graphite' ? 'dark' : 'system'),
  workspace: {
    order: value.workspace?.order ?? [...widgetIds],
    hidden: value.workspace?.hidden ?? [],
    wide: value.workspace?.wide ?? ['applications'],
    pinnedApps: value.workspace?.pinnedApps ?? [],
    showAllApps: value.workspace?.showAllApps ?? false,
    ...(value.workspace?.layout ? { layout: value.workspace.layout } : {}),
  },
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
        : { ...defaultDesktopPreferences, ...cachedAppearance, appearance: normaliseDesktopAppearance(cachedAppearance.appearance) },
      available: true,
    };
  } catch {
    return { preferences: defaultDesktopPreferences, available: false };
  }
}

export function readCachedDesktopPreferences(): DesktopPreferences {
  return readPreferenceCache().preferences;
}

export type PreferenceContext = {
  preferences: DesktopPreferences;
  resolvedMode: ResolvedColourMode;
  activeThemePack: { id: string; version: string; name: string } | null;
  frameworkAppearanceMode: FrameworkShellAppearance['mode'];
  setFrameworkAppearance: (appearance: FrameworkShellAppearance | null) => void;
  cacheAvailable: boolean;
  update: (value: Partial<DesktopPreferences>) => void;
  commit: (value: Partial<DesktopPreferences>) => Promise<void>;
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
  const legacyTheme = useThemePack(isLoggedIn);
  const [cache] = useState(readPreferenceCache);
  const [preferences, setPreferences] = useState(cache.preferences);
  const currentPreferences = useRef(preferences);
  const replacePreferences = useCallback((value: DesktopPreferences | ((previous: DesktopPreferences) => DesktopPreferences)) => {
    const next = typeof value === 'function' ? value(currentPreferences.current) : value;
    currentPreferences.current = next;
    setPreferences(next);
  }, []);
  const [preview, setPreview] = useState<DesktopPreferences | null>(null);
  const displayed = preview ?? preferences;
  const displayedWallpaper = resolveWallpaperKey(displayed);
  const [wallpaperRevision, setWallpaperRevision] = useState(0);
  const resolvedMode = useResolvedColourMode(displayed.mode);
  const [cacheAvailable, setCacheAvailable] = useState(cache.available);
  const [initialLoadComplete, setInitialLoadComplete] = useState(false);
  const [loadStateSession, setLoadStateSession] = useState<object | null>(null);
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const booting = isLoggedIn && (!initialLoadComplete || loadStateSession !== sessionEpoch || workspaceLoading);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [serverReady, setServerReady] = useState(false);
  const [capabilities, setCapabilities] = useState(unavailableWorkspaceCapabilities);
  const [frameworkState, setFrameworkState] = useState<{ session: object; appearance: FrameworkShellAppearance } | null>(null);
  const frameworkAppearance = isLoggedIn && frameworkState?.session === sessionEpoch ? frameworkState.appearance : null;
  const frameworkAppearanceMode =
    frameworkAppearance?.mode ?? (capabilities.frameworkSelected || capabilities.frameworkDefault ? 'default' : 'inherit');
  const frameworkPalette = frameworkAppearance?.mode === 'framework' ? frameworkAppearance.palette : null;
  const themePack = frameworkAppearanceMode === 'inherit' ? legacyTheme : null;
  const setFrameworkAppearance = useCallback(
    (appearance: FrameworkShellAppearance | null) => {
      if (sessionAbortSignal.aborted) return;
      setFrameworkState((current) => {
        if (!appearance) return current?.session === sessionEpoch ? null : current;
        if (current?.session === sessionEpoch && current.appearance.mode === appearance.mode) {
          if (current.appearance.mode !== 'framework' || (appearance.mode === 'framework' && appearance.palette === current.appearance.palette))
            return current;
        }
        return { session: sessionEpoch, appearance };
      });
    },
    [sessionEpoch, sessionAbortSignal],
  );
  const capabilityRef = useRef(capabilities);
  const acceptCapabilities = useCallback((header: string | null) => {
    capabilityRef.current = workspaceCapabilities(header);
    setCapabilities((current) =>
      current.toolbarOrder === capabilityRef.current.toolbarOrder &&
      current.workspaceLayout === capabilityRef.current.workspaceLayout &&
      current.frameworkThemes === capabilityRef.current.frameworkThemes &&
      current.frameworkSelected === capabilityRef.current.frameworkSelected &&
      current.frameworkDefault === capabilityRef.current.frameworkDefault
        ? current
        : capabilityRef.current,
    );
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
  const automaticColours = !frameworkPalette && displayed.appearance.wallpaperColours && !preview ? displayedWallpaperColours : null;
  const completingSetup = useRef(false);
  const [syncState, setSyncState] = useState<PreferenceContext['syncState']>('local');
  const appearancePainted = useRef(false);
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
  const requestSignal = useCallback(() => AbortSignal.any([sessionAbortSignal, AbortSignal.timeout(20_000)]), [sessionAbortSignal]);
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
    resetGeneration.current = undefined;
    setServerReady(false);
    capabilityRef.current = unavailableWorkspaceCapabilities;
    setCapabilities(unavailableWorkspaceCapabilities);
    setInitialLoadComplete(false);
    setPreview(null);
  }, [sessionEpoch]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const effectiveMode = displayed.mode === 'system' ? readSystemColourMode() : resolvedMode;
    const apply = () => {
      root.dataset.desktopPreset = automaticColours?.preset ?? displayed.preset;
      root.dataset.desktopMode = effectiveMode;
      root.dataset.desktopWallpaper = displayedWallpaper;
      root.dataset.desktopLocalWallpaper = String(displayed.wallpaperMode === 'custom' && Boolean(displayed.appearance.wallpaperImage));
      root.dataset.orbisAppearanceReady = 'true';
      applyFrameworkShellPalette(root, null);
      applyThemePackRuntime(themePack, effectiveMode, displayed.wallpaperMode === 'theme', !automaticColours?.preset);
      if (frameworkPalette) applyFrameworkShellPalette(root, frameworkPalette);
      const colours = wallpaperColourOverrides(automaticColours);
      const personal = { ...displayed.appearance, ...desktopMaterialForMode(displayed.appearance, effectiveMode), ...colours };
      applyAppearanceRuntime(
        frameworkPalette ? { ...personal, themeColour: null, accent: null } : themePackAppearance(themePack, personal),
        effectiveMode,
      );
    };
    transitionAppearance(
      apply,
      // A mode switch blends the whole workspace, including wallpaper-derived colours.
      appearancePainted.current &&
        (root.dataset.desktopMode !== effectiveMode || (!automaticColours && !frameworkPalette && root.dataset.orbisFramework !== 'true')),
      JSON.stringify([
        effectiveMode,
        displayed.preset,
        displayed.appearance,
        displayedWallpaper,
        displayed.wallpaperMode,
        themePack,
        frameworkPalette,
        automaticColours,
      ]),
      effectiveMode,
      automaticColours?.preset ?? displayed.preset,
    );
    appearancePainted.current = true;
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
    displayedWallpaper,
    displayed.mode,
    displayed.wallpaperMode,
    resolvedMode,
    themePack,
    frameworkPalette,
    automaticColours,
  ]);

  useEffect(() => {
    if (isLoggedIn && (!initialLoadComplete || loadStateSession !== sessionEpoch)) return;
    try {
      const stored = JSON.stringify(preferences);
      localStorage.setItem(STORAGE_KEY, stored);
      setCacheAvailable(localStorage.getItem(STORAGE_KEY) === stored);
      window.dispatchEvent(new Event(appearanceCacheEvent));
    } catch {
      setCacheAvailable(false);
    }
  }, [initialLoadComplete, isLoggedIn, preferences, loadStateSession, sessionEpoch]);

  useEffect(() => {
    if (!isLoggedIn || sessionAbortSignal.aborted) {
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
    let preferenceGeneration: string | null = null;
    let preferenceCapabilities: string | null = null;
    setSyncState('loading');
    setLoadError(false);
    Promise.all(
      ['/api/desktop-preferences', '/api/desktop-preferences/onboarding'].map(async (url) => {
        const response = await dashboardFetch(url, {
          credentials: 'include',
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, sessionAbortSignal]),
        });
        if (!response.ok) throw new Error('Preference load failed');
        if (url === '/api/desktop-preferences') {
          preferenceGeneration = response.headers.get('X-Orbis-Reset-Generation');
          preferenceCapabilities = response.headers.get('X-Orbis-Preference-Capabilities');
        }
        return response.json() as Promise<unknown>;
      }),
    )
      .then(([value, setup]) => {
        if (!isPreferences(value)) throw new Error('Invalid server preferences');
        const status = onboardingStatus(setup);
        if (preferenceGeneration !== null && preferenceGeneration !== (status.generation ?? 'none')) throw new Error('Preference generation changed');
        if (disposed || controller.signal.aborted || !isCurrentSession()) return;
        if (revision.current === loadRevision && canReplace) {
          acknowledgedRevision.current = loadRevision;
          replacePreferences(normalisePreferences(value));
        }
        acceptCapabilities(preferenceCapabilities);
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
  }, [isLoggedIn, loadAttempt, sessionEpoch, sessionAbortSignal, isCurrentSession, replacePreferences, acceptCapabilities]);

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
      let preferenceGeneration: string | null = null;
      let preferenceCapabilities: string | null = null;
      try {
        const [value, setup] = await Promise.all(
          ['/api/desktop-preferences', '/api/desktop-preferences/onboarding'].map(async (url) => {
            const response = await dashboardFetch(url, {
              credentials: 'include',
              cache: 'no-store',
              signal: AbortSignal.any([controller.signal, sessionAbortSignal, AbortSignal.timeout(10_000)]),
            });
            if (!response.ok) throw new Error('Preference refresh failed');
            if (url === '/api/desktop-preferences') {
              preferenceGeneration = response.headers.get('X-Orbis-Reset-Generation');
              preferenceCapabilities = response.headers.get('X-Orbis-Preference-Capabilities');
            }
            return response.json() as Promise<unknown>;
          }),
        );
        const status = onboardingStatus(setup);
        if (preferenceGeneration !== null && preferenceGeneration !== (status.generation ?? 'none')) throw new Error('Preference generation changed');
        if (!disposed && canSave() && isPreferences(value)) {
          acceptCapabilities(preferenceCapabilities);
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
            window.dispatchEvent(new Event(themePacksChanged));
            window.dispatchEvent(new Event(clientStatusHintEvent));
          }
          setRequiresOnboarding(!status.complete);
          setOnboardingGeneration(status.generation);
          setOnboardingOrigin(status.origin);
          if (reset || (revision.current === currentRevision && acknowledgedRevision.current === currentRevision)) {
            const next = normalisePreferences(value);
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
  }, [serverReady, sessionAbortSignal, canSave, replacePreferences, acceptCapabilities]);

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
          <button
            type="button"
            className="btn btn-outline-primary"
            onClick={() => {
              const target =
                document.querySelector<HTMLElement>('.desktop-search-trigger, .desktop-auth input') ??
                document.querySelector<HTMLElement>('#root button:not([disabled]), #root a[href]') ??
                document.getElementById('root');
              target?.focus({ preventScroll: true });
              toast.dismiss(LOAD_NOTICE);
              setLoadAttempt((previous) => previous + 1);
            }}
          >
            Retry
          </button>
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
        if (superseded || !canSave() || saveRevision !== revision.current || generation !== resetGeneration.current) return;
        try {
          const response = await dashboardFetch('/api/desktop-preferences', {
            method: 'PUT',
            credentials: 'include',
            keepalive: true,
            signal: requestSignal(),
            headers: { 'Content-Type': 'application/json', 'X-Orbis-Reset-Generation': generation ?? 'none' },
            body: JSON.stringify(savePayload(currentPreferences.current, capabilityRef.current)),
          });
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
  }, [preferences, serverReady, saveQueue, canSave, isCurrentSession, requestSignal]);

  const update = (value: Partial<DesktopPreferences>) => {
    if (!canEdit() || completingSetup.current) return;
    if (!isPreferences({ ...currentPreferences.current, ...value })) return;
    revision.current += 1;
    for (const key of Object.keys(value)) fieldEdits.current.set(key as keyof DesktopPreferences, revision.current);
    setSyncState(isLoggedIn ? (serverReady ? 'saving' : syncState === 'loading' ? 'loading' : 'error') : 'local');
    replacePreferences((previous) => {
      const next = { ...previous, ...value };
      if (value.appearance) next.appearance = { ...value.appearance, wallpaperUnsplash: previous.appearance.wallpaperUnsplash };
      return isPreferences(next) ? next : previous;
    });
  };

  const commitPatch = async (makePatch: (current: DesktopPreferences) => Partial<DesktopPreferences>) => {
    if (!canSave() || !serverReady || completingSetup.current) throw new Error('These settings cannot be saved yet. Try again.');
    const expectedRevision = revision.current;
    const generation = resetGeneration.current;
    setSyncState('saving');
    const write = async () => {
      if (!canSave()) throw new Error('Your session changed. Reload your settings before saving.');
      if (generation !== resetGeneration.current) throw new Error('Orbis was reset. Reload your settings before saving.');
      if (revision.current !== expectedRevision) throw new Error('Settings changed while saving. Try again.');
      const baseline = currentPreferences.current;
      const submittedFieldEdits = new Map(fieldEdits.current);
      const value = makePatch(baseline);
      const next = { ...baseline, ...value };
      if (!isPreferences(next)) throw new Error('Invalid settings. Try again.');
      const response = await dashboardFetch('/api/desktop-preferences', {
        method: 'PUT',
        credentials: 'include',
        signal: requestSignal(),
        headers: {
          'Content-Type': 'application/json',
          'X-Orbis-Reset-Generation': generation ?? 'none',
        },
        body: JSON.stringify(savePayload(next, capabilityRef.current)),
      });
      if (!response.ok) throw new Error('The settings could not be saved. Try again.');
      if (typeof value.showLogicalProcessors === 'boolean') {
        const saved: unknown = await response.json();
        if (!isPreferences(saved)) throw new Error('The saved preferences could not be verified.');
        if (typeof value.showLogicalProcessors === 'boolean' && saved.showLogicalProcessors !== value.showLogicalProcessors)
          throw new Error('The server did not save the logical processor setting.');
      }
      if (!isCurrentSession()) throw new Error('Your session changed. Reload your settings before saving.');
      if (generation !== resetGeneration.current) throw new Error('Orbis was reset. Reload your settings before saving.');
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
    const pending = saveQueue.enqueue(write);
    try {
      await pending;
    } catch (error) {
      if (isCurrentSession() && generation === resetGeneration.current) setSyncState('error');
      throw error;
    }
  };

  const commit = (value: Partial<DesktopPreferences>) => commitPatch(() => value);
  const commitWallpaperChoice = ({ appearance, ...value }: WallpaperChoicePatch) =>
    commitPatch((baseline) => ({ ...value, appearance: { ...baseline.appearance, ...appearance } }));

  const reset = () => {
    if (!canEdit() || completingSetup.current) return;
    if (canSave() && serverReady) {
      void commitPatch(() => ({ ...defaultDesktopPreferences, workspace: { ...defaultDesktopPreferences.workspace } })).catch(() => undefined);
      return;
    }
    revision.current += 1;
    for (const key of Object.keys(defaultDesktopPreferences)) fieldEdits.current.set(key as keyof DesktopPreferences, revision.current);
    setSyncState(isLoggedIn ? (serverReady ? 'saving' : syncState === 'loading' ? 'loading' : 'error') : 'local');
    replacePreferences({ ...defaultDesktopPreferences, workspace: { ...defaultDesktopPreferences.workspace } });
  };

  const updateAppearance = (value: Partial<DesktopAppearance>) => {
    if (!canEdit() || completingSetup.current || !desktopAppearanceSchema.allows(value)) return;
    revision.current += 1;
    fieldEdits.current.set('appearance', revision.current);
    setSyncState(isLoggedIn ? (serverReady ? 'saving' : syncState === 'loading' ? 'loading' : 'error') : 'local');
    const { wallpaperUnsplash: _selection, ...appearance } = value;
    replacePreferences((previous) => ({ ...previous, appearance: mergeAppearance(previous.appearance, appearance) }));
  };

  const updateWindow = (id: DesktopWindowId, value: DesktopWindowState) => {
    if (!canEdit() || completingSetup.current) return;
    if (!desktopWindowsSchema.allows({ [id]: value })) return;
    revision.current += 1;
    fieldEdits.current.set('windows', revision.current);
    setSyncState(isLoggedIn ? (serverReady ? 'saving' : syncState === 'loading' ? 'loading' : 'error') : 'local');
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
      if (!canSave()) throw new Error('Your session changed. Reload your settings before saving.');
      if (generation !== resetGeneration.current) throw new Error('Orbis was reset. Reload setup before saving.');
      const saved = await dashboardFetch('/api/desktop-preferences', {
        method: 'PUT',
        credentials: 'include',
        signal: requestSignal(),
        headers: { 'Content-Type': 'application/json', 'X-Orbis-Reset-Generation': generation ?? 'none' },
        body: JSON.stringify(savePayload(next, capabilityRef.current)),
      });
      if (!isCurrentSession()) throw new Error('Your session changed. Reload your settings before saving.');
      if (generation !== resetGeneration.current) throw new Error('Orbis was reset. Reload setup before saving.');
      if (!saved.ok) throw new Error('Server settings could not be saved. Try again.');
      const captureCompletedSetup = capture ? await capture() : false;
      if (!isCurrentSession()) throw new Error('Your session changed. Reload your settings before saving.');
      if (generation !== resetGeneration.current) throw new Error('Orbis was reset. Reload setup before saving.');
      const completed = await dashboardFetch('/api/desktop-preferences/onboarding', {
        method: captureCompletedSetup ? 'GET' : 'POST',
        credentials: 'include',
        signal: requestSignal(),
        headers: { 'X-Orbis-Reset-Generation': generation ?? 'none' },
      });
      if (!completed.ok || (await completed.json()).complete !== true) throw new Error('Setup could not be completed. Try again.');
      if (!isCurrentSession()) throw new Error('Your session changed. Reload your settings before saving.');
      if (generation !== resetGeneration.current) throw new Error('Orbis was reset. Reload setup before saving.');
      acknowledgedRevision.current = saveRevision;
      replacePreferences(next);
      setPreview(null);
      setRequiresOnboarding(false);
      setSyncState('saved');
    };
    const pending = saveQueue.enqueue(save);
    try {
      await pending;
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
        activeThemePack: themePack ? { id: themePack.id, version: themePack.version, name: themePack.name } : null,
        frameworkAppearanceMode,
        setFrameworkAppearance,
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
      <MotionPreferences reduced={displayed.appearance.motion === 'reduced' || displayed.appearance.lowEffects}>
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

const DisplayContext = createContext<Pick<PreferenceContext, 'preferences' | 'resolvedMode'> | null>(null);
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
