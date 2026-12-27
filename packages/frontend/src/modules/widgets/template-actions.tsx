import { useDecided } from '@/modules/themes/active-look';
import type { ViewAction } from '@runtipi/common/schemas/template-view';
import { inSentinel } from '@/modules/themes/session/end-orbis';
import { appActions, type AppActionName } from '@runtipi/common/schemas/theme/basics';
import type { ActionName } from '@runtipi/common/schemas/theme/registry';
import { useQueryClient } from '@tanstack/react-query';
import { createContext, type ReactNode, useContext, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router';
import type { LinksDto, MyAppsDto } from '@/api-client';
import { getInstalledAppsOptions, getLinksOptions } from '@/api-client/@tanstack/react-query.gen';
import { useAppContext } from '@/context/app-context';
import { appDestinations } from '@/desktop/app-destinations';
import { useAppLauncher, useOpenApps } from '@/desktop/app-launcher';
import { primaryAppAddress } from '@/desktop/app-opening';
import { openCommandSearch } from '@/desktop/command-search-event';
import SearchAppActionDialog from '@/desktop/command-search-app-action';
import { ClusterContext } from '@/desktop/cluster-context';
import { clusterApp, serverAppsQuery, useBrowser, usePairedServers, type ClusterApp, type ServerApps } from '@/desktop/paired-apps';
import type { PairedAppCommand } from '@/modules/app/containers/app-actions/paired-app-actions';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { useDesktopPreferences } from '@/desktop/preferences';
import { openAssistant } from '@/modules/assistant/assistant-access';
import { copyText } from '@/lib/clipboard';
import { useThemeSoundPreferences } from '@/modules/interface-theme/theme-sound-preferences';
import { withoutPlaces } from '@/desktop/desktop-icons';
import { iconAction, isIconAction, takeOut, throwAway, type IconQuestion } from '@/modules/themes/shell/icon-actions';
import { setIconOrder, useIconOrder } from '@/modules/themes/shell/icon-order';

const pages: Record<string, string> = { home: '/dashboard', store: '/app-store' };

/** Where a page or one of its modules is shown: "store", "settings.security". */
export function pageAddress(target: string) {
  const [page = '', category] = target.split('.');
  const path = pages[page] ?? `/${page}`;
  if (!category || page === 'home') return path;
  return `${path}?${page === 'settings' ? 'tab' : 'section'}=${encodeURIComponent(category)}`;
}

/** What only a shell or the window around a template can do. Without one these buttons are left out. */
export type ShellActions = Partial<Record<ActionName, () => void>>;
export const ShellActionsContext = createContext<ShellActions>({});

export type InstalledApp = MyAppsDto['installed'][number];
/** Something Orbis asks or shows before it does it. */
export type AppQuestion =
  | { kind: 'start' | 'stop' | 'restart' | 'update' | 'uninstall' | 'settings'; app: InstalledApp }
  | { kind: 'paired'; action: PairedAppCommand['action']; paired: ClusterApp; app?: undefined }
  | { kind: 'add-link'; app?: undefined }
  | { kind: 'add-widget'; app?: undefined }
  | { kind: 'install'; urn: string; app?: undefined }
  | (IconQuestion & { app?: undefined })
  | { kind: 'update-all'; app?: undefined };
/** Set by a workspace that has a place for these questions, so that they outlive the menu they came from. */
export const AskAppContext = createContext<((question: AppQuestion) => void) | null>(null);

const appUpdateWaits = (app: Pick<InstalledApp['app'], 'version' | 'ignoredVersion'>, metadata: Pick<InstalledApp['metadata'], 'latestVersion'>) =>
  Number(app.version ?? 0) < Number(metadata?.latestVersion || 0) && app.ignoredVersion !== metadata.latestVersion;
export const hasAppUpdate = ({ app, metadata }: InstalledApp) => appUpdateWaits(app, metadata);
const isAppAction = (action: string): action is AppActionName => (appActions as readonly string[]).includes(action);
const forOperators: ReadonlySet<string> = new Set([
  'start-app',
  'stop-app',
  'restart-app',
  'update-app',
  'app-settings',
  'uninstall-app',
  'update-all-apps',
  'add-app',
  'open-sentinel',
  'suspend-orbis',
  'restart-server',
  'turn-off-server',
  'restart-orbis',
  'turn-off-orbis',
]);
/** What nothing but the shell or the window around it can do. */
const shellOnly = (action: string) => action.startsWith('go-') || action.endsWith('-window') || action.includes('-windows');
const settled = (status: string) => status === 'running' || status === 'stopped';

/** What the buttons of a template do. `question` has to stand on the page, because apps are only started and stopped after asking. */
export function useTemplateActions(given?: ShellActions): {
  press: (action: ViewAction) => (() => void) | undefined;
  /** Whether this account can do it at all, if not right now. */
  able: (action: string) => boolean;
  /** Whether a line that switches something is on now. Undefined for everything else. */
  ticked: (action: ViewAction) => boolean | undefined;
  /** Puts icons into the bin without asking, as dropping them there does. */
  discard: (ids: string[]) => void;
  /** Puts icons from the bin where they were dropped. */
  takeBack: (ids: string[], place: { x: number; y: number }) => void;
  question: ReactNode;
} {
  const navigate = useNavigate();
  const client = useQueryClient();
  const openApp = useAppLauncher();
  const { apps: opened, openAs } = useOpenApps();
  const access = usePlatformAccess();
  const { user, userSettings, assistantReady } = useAppContext();
  const { preferences, update, resolvedMode } = useDesktopPreferences();
  const decided = useDecided();
  const around = useContext(ShellActionsContext);
  const shell = given ?? around;
  const outer = useContext(AskAppContext);
  // Its window in a theme says what is missing and leads there.
  const asks = user.operator && (assistantReady === true || Boolean(outer));
  const [asked, askHere] = useState<AppQuestion>();
  const { workspace } = preferences;
  const servers = useContext(ClusterContext)?.data?.servers;
  const pairedServers = usePairedServers();
  const browser = useBrowser(pairedServers.length > 0);
  const sounds = useThemeSoundPreferences(user.id);
  const order = useIconOrder();
  const icons = useMemo(
    () => ({
      workspace,
      save: (desktopIcons: NonNullable<typeof workspace.desktopIcons>) => update({ workspace: { ...workspace, desktopIcons } }),
      installed: () => client.getQueryData<MyAppsDto>(getInstalledAppsOptions().queryKey)?.installed,
      links: () => client.getQueryData<LinksDto>(getLinksOptions().queryKey)?.links,
    }),
    [client, update, workspace],
  );
  const press = useMemo(() => {
    // An app may be written with its store or without it.
    const match = (target: string, installed?: InstalledApp[]) =>
      installed?.find(({ info }) => info.urn === target || info.urn.split(':')[0] === target);
    const known = (target: string) => match(target, client.getQueryData<MyAppsDto>(getInstalledAppsOptions().queryKey)?.installed);
    const address = (found: InstalledApp) =>
      primaryAppAddress(appDestinations(found, userSettings, window.location.hostname, access), window.location.origin);
    /** An app of a paired server is written with the server before it. */
    const onPaired = (target: string) => {
      const [serverId, urn] = target.split('/');
      const server = pairedServers.find(({ id }) => id === serverId);
      const state = server && client.getQueryState<ServerApps>(serverAppsQuery(server).queryKey);
      const entry = state?.data?.installed.find(({ info }) => info.urn === urn);
      if (!server || !state?.data || !entry) return undefined;
      const stale = state.status === 'error' || Boolean(state.data.offline);
      return { app: clusterApp(server, entry, state.data, stale, browser), offered: state.data.actions ?? [] };
    };
    const pressPaired = (action: AppActionName, target: string): (() => void) | undefined => {
      const found = onPaired(target);
      if (!found) return undefined;
      const { app, offered } = found;
      const { key, request, stale, updateAvailable, path } = app;
      const { status } = app.entry.app;
      const details = () => void navigate(path);
      const command = (name: PairedAppCommand['action'], now: boolean) =>
        user.operator && !stale && now && offered.includes(name)
          ? () => (outer ? outer({ kind: 'paired', action: name, paired: app }) : details())
          : undefined;
      switch (action) {
        case 'open-app':
          return () => (request ? void openApp(request) : details());
        case 'open-app-tab':
          return request && (() => void openApp(request, true));
        case 'open-app-beside':
        case 'open-app-full':
          return request && (() => void (openAs(request, action === 'open-app-full' ? 'full' : 'beside') || openApp(request)));
        case 'reload-app':
          return opened.find(({ urn }) => urn === key)?.reload;
        case 'copy-app-address':
          return request && (() => void copyAddress(request.launchUrl));
        case 'app-details':
          return details;
        case 'start-app':
          return command('start', status === 'stopped');
        case 'stop-app':
          return command('stop', status === 'running');
        case 'restart-app':
          return command('restart', status === 'running');
        case 'update-app':
          return command('update', settled(status) && updateAvailable);
        case 'uninstall-app':
          return command('uninstall', settled(status));
        case 'pin-app':
        case 'unpin-app': {
          const pinned = workspace.pinnedApps.includes(key);
          return pinned === (action === 'unpin-app') ? () => pin(key, !pinned) : undefined;
        }
        default:
          return undefined;
      }
    };
    const copyAddress = async (url: string) => {
      if (await copyText(url)) toast.success('Address copied.');
      else toast.error('The address could not be copied.');
    };
    const failed = () => toast.error('The installed apps could not be read. Try again.');
    const place = (urn: string) => urn.split(':').reverse().map(encodeURIComponent).join('/');
    const pin = (urn: string, pinned: boolean) => {
      const others = workspace.pinnedApps.filter((entry) => entry !== urn);
      update({ workspace: { ...workspace, pinnedApps: pinned ? [...others, urn] : others } });
    };

    const run = async (action: AppActionName, target: string) => {
      const { installed } = await client.ensureQueryData(getInstalledAppsOptions());
      const found = match(target, installed);
      if (!found) {
        if (action === 'app-details' && target.includes(':')) return navigate(`/app-store/${place(target)}`);
        toast.error(`${target.split(':')[0]} is not installed.`);
        return;
      }
      const { info } = found;
      const details = (tab = '') => navigate(`/apps/${place(info.urn)}${tab && `?tab=${tab}`}`);
      const launchUrl = address(found);
      const request = { ...info, ...(launchUrl && { launchUrl }) };
      const ask = (kind: 'start' | 'stop' | 'restart' | 'update' | 'uninstall' | 'settings') => {
        if (outer) outer({ kind, app: found });
        else if (kind === 'start' || kind === 'stop' || kind === 'restart') askHere({ kind, app: found });
        else if (kind === 'update') navigate(`/apps/${place(info.urn)}/update`);
        else details();
      };
      const inTab = () => launchUrl && window.open(launchUrl, '_blank', 'noopener,noreferrer');
      switch (action) {
        case 'open-app':
          if (!launchUrl) details();
          else if (!openApp(request)) inTab();
          return;
        case 'open-app-tab':
          if (launchUrl && !openApp(request, true)) inTab();
          return;
        case 'open-app-beside':
        case 'open-app-full':
          if (launchUrl && !openAs(request, action === 'open-app-full' ? 'full' : 'beside') && !openApp(request)) inTab();
          return;
        case 'reload-app':
          return opened.find(({ urn }) => urn === info.urn)?.reload();
        case 'copy-app-address':
          return launchUrl ? copyAddress(launchUrl) : undefined;
        case 'app-details':
          return details();
        case 'app-logs':
          return details('logs');
        case 'app-backups':
          return details('backups');
        case 'pin-app':
        case 'unpin-app':
          return pin(info.urn, action === 'pin-app');
        default:
          return ask(action === 'app-settings' ? 'settings' : (action.slice(0, -'-app'.length) as 'start'));
      }
    };
    /** Only what makes sense for this app right now. What is not known yet stays offered. */
    const possible = (action: AppActionName, target: string) => {
      const found = known(target);
      if (!found) return true;
      const { status } = found.app;
      const pinned = workspace.pinnedApps.includes(found.info.urn);
      switch (action) {
        case 'open-app':
          return true;
        case 'open-app-tab':
        case 'open-app-beside':
        case 'open-app-full':
        case 'copy-app-address':
          return Boolean(address(found));
        case 'reload-app':
          return opened.some(({ urn }) => urn === found.info.urn);
        case 'start-app':
          return user.operator && status === 'stopped';
        case 'stop-app':
        case 'restart-app':
          return user.operator && status === 'running';
        case 'update-app':
          return user.operator && settled(status) && hasAppUpdate(found);
        case 'app-settings':
        case 'uninstall-app':
          return user.operator && settled(status);
        case 'pin-app':
          return !pinned;
        case 'unpin-app':
          return pinned;
        default:
          return true;
      }
    };
    const openLink = async (target: string) => {
      const { links } = await client.ensureQueryData(getLinksOptions());
      const link = links.find(({ id }) => String(id) === target);
      if (link) window.open(link.url, '_blank', 'noopener,noreferrer');
    };
    return ({ action, target: written = '' }: ViewAction) => {
      const target = written.replace(/^(?:app|link|page|category|server|task):/, '');
      const elsewhere = target.includes('/') && written.startsWith('app:');
      // Only apps of this server have an icon on the desktop.
      if (isIconAction(action)) return elsewhere ? undefined : iconAction(action, written, { ...icons, ask: outer });
      if (isAppAction(action)) {
        if (target.includes('/')) return pressPaired(action, target);
        // An entry of the store that is not installed has a page and nothing else.
        const stranger = written.startsWith('app:') && client.getQueryData(getInstalledAppsOptions().queryKey) && !known(target);
        if (stranger ? action !== 'app-details' : !possible(action, target)) return undefined;
        return () => void run(action, target).catch(failed);
      }
      switch (action) {
        case 'open-page':
          return () => navigate(pageAddress(target));
        case 'install-app':
          if (known(target)) return undefined;
          return outer && user.operator && target.includes(':')
            ? () => outer({ kind: 'install', urn: target })
            : () => navigate(`/app-store/${place(target)}`);
        case 'open-link':
          return () => void openLink(target).catch(() => toast.error('The links could not be read. Try again.'));
        case 'add-app':
          return user.operator ? () => navigate('/apps/create') : undefined;
        case 'add-link':
          return outer ? () => outer({ kind: 'add-link' }) : () => navigate('/apps');
        case 'open-server': {
          const server = servers?.find(({ id }) => id === target);
          if (server?.local) return () => navigate(pageAddress('home'));
          return server?.url ? () => window.open(server.url, '_blank', 'noopener,noreferrer') : undefined;
        }
        case 'update-all-apps': {
          const installed = client.getQueryData<MyAppsDto>(getInstalledAppsOptions().queryKey)?.installed;
          const waiting = pairedServers.some((server) => {
            const list = client.getQueryData<ServerApps>(serverAppsQuery(server).queryKey);
            return list?.actions?.includes('update') && !list.offline && list.installed.some(({ app, metadata }) => appUpdateWaits(app, metadata));
          });
          if (!user.operator || (installed && !installed.some(hasAppUpdate) && !waiting)) return undefined;
          return outer ? () => outer({ kind: 'update-all' }) : () => navigate(pageAddress('updates.apps'));
        }
        case 'task-details':
          return target ? () => navigate(`/tasks?task=${encodeURIComponent(target)}`) : undefined;
        case 'toggle-sounds':
          return () => sounds.save(!sounds.enabled, sounds.volume);
        case 'sort-icons':
          return () => {
            setIconOrder(target);
            if (workspace.desktopIcons?.places) icons.save(withoutPlaces(workspace.desktopIcons));
          };
        case 'open-assistant':
          return asks ? () => openAssistant(written, { now: Boolean(written) }) : undefined;
        case 'search':
          return () => openCommandSearch();
        case 'switch-mode':
          return decided.has('mode') ? undefined : () => update({ mode: resolvedMode === 'dark' ? 'light' : 'dark' });
        case 'orbis-look':
          return () => void import('@/modules/themes/loader/theme-loader').then(({ returnToOrbis }) => returnToOrbis());
        case 'open-sentinel':
        case 'suspend-orbis':
        case 'restart-server':
        case 'turn-off-server':
        case 'restart-orbis':
        case 'turn-off-orbis':
          return user.operator ? () => window.location.assign(`/recovery/${inSentinel[action]}`) : undefined;
        default:
          return shell[action as ActionName];
      }
    };
  }, [
    access,
    browser,
    pairedServers,
    asks,
    client,
    icons,
    navigate,
    openApp,
    openAs,
    opened,
    outer,
    resolvedMode,
    decided,
    shell,
    update,
    user.operator,
    userSettings,
    workspace,
    servers,
    sounds.enabled,
    sounds.volume,
    sounds.save,
  ]);
  const able = (action: string) =>
    !(action === 'open-assistant' && !asks) && !(forOperators.has(action) && !user.operator) && (!shellOnly(action) || Object.hasOwn(shell, action));
  return {
    press,
    able,
    discard: (ids) => throwAway(ids, icons),
    takeBack: (ids, place) => takeOut(ids, place, icons),
    ticked: ({ action, target }) => (action === 'toggle-sounds' ? sounds.enabled : action === 'sort-icons' ? target === order : undefined),
    question:
      asked?.app && (asked.kind === 'start' || asked.kind === 'stop' || asked.kind === 'restart') ? (
        <SearchAppActionDialog
          request={{ action: asked.kind, urn: asked.app.info.urn, name: asked.app.info.name }}
          onClose={() => askHere(undefined)}
        />
      ) : null,
  };
}
