import type { ViewAction } from '@runtipi/common/schemas/template-view';
import { useQueryClient } from '@tanstack/react-query';
import { createContext, type ReactNode, useContext, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { useAppContext } from '@/context/app-context';
import { appDestinations } from '@/desktop/app-destinations';
import { useAppLauncher } from '@/desktop/app-launcher';
import { primaryAppAddress } from '@/desktop/app-opening';
import { openCommandSearch } from '@/desktop/command-search-event';
import SearchAppActionDialog, { type SearchAppAction } from '@/desktop/command-search-app-action';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { useDesktopPreferences } from '@/desktop/preferences';

const pages: Record<string, string> = { home: '/dashboard', store: '/app-store' };

/** Where a page or one of its modules is shown: "store", "settings.security". */
export function pageAddress(target: string) {
  const [page = '', category] = target.split('.');
  const path = pages[page] ?? `/${page}`;
  if (!category || page === 'home') return path;
  return `${path}?${page === 'settings' ? 'tab' : 'section'}=${encodeURIComponent(category)}`;
}

/** What only a shell can do. Without one these buttons are left out. */
export type ShellActions = Partial<Record<'log-out' | 'power' | 'show-desktop', () => void>>;
export const ShellActionsContext = createContext<ShellActions>({});

/** What the buttons of a template do. `question` has to stand on the page, because apps are only started and stopped after asking. */
export function useTemplateActions(given?: ShellActions): { press: (action: ViewAction) => (() => void) | undefined; question: ReactNode } {
  const navigate = useNavigate();
  const client = useQueryClient();
  const openApp = useAppLauncher();
  const access = usePlatformAccess();
  const { user, userSettings } = useAppContext();
  const { update, resolvedMode } = useDesktopPreferences();
  const around = useContext(ShellActionsContext);
  const shell = given ?? around;
  const [asked, ask] = useState<SearchAppAction>();
  const press = useMemo(() => {
    // An app may be written with its store or without it.
    const find = async (target: string) => {
      const { installed } = await client.ensureQueryData(getInstalledAppsOptions());
      const found = installed.find(({ info }) => info.urn === target || info.urn.split(':')[0] === target);
      if (!found) toast.error(`${target.split(':')[0]} is not installed.`);
      return found;
    };
    const failed = () => toast.error('The installed apps could not be read. Try again.');
    const open = async (target: string) => {
      const found = await find(target);
      if (!found) return;
      const { info } = found;
      const launchUrl = primaryAppAddress(appDestinations(found, userSettings, window.location.hostname, access), window.location.origin);
      if (!launchUrl) navigate(`/apps/${info.urn.split(':').reverse().join('/')}`);
      else if (!openApp({ ...info, launchUrl })) window.open(launchUrl, '_blank', 'noopener,noreferrer');
    };
    const change = async (action: 'start' | 'stop', target: string) => {
      const found = await find(target);
      if (found) ask({ action, urn: found.info.urn, name: found.info.name });
    };
    return ({ action, target = '' }: ViewAction) => {
      switch (action) {
        case 'open-page':
          return () => navigate(pageAddress(target));
        case 'open-app':
          return () => void open(target).catch(failed);
        case 'start-app':
        case 'stop-app':
          return user.operator ? () => void change(action === 'start-app' ? 'start' : 'stop', target).catch(failed) : undefined;
        case 'search':
          return () => openCommandSearch();
        case 'switch-mode':
          return () => update({ mode: resolvedMode === 'dark' ? 'light' : 'dark' });
        case 'orbis-look':
          return () => void import('@/modules/themes/loader/theme-loader').then(({ returnToOrbis }) => returnToOrbis());
        case 'open-sentinel':
          return user.operator ? () => window.location.assign('/recovery/') : undefined;
        case 'log-out':
        case 'power':
        case 'show-desktop':
          return shell[action];
        default:
          return undefined;
      }
    };
  }, [access, client, navigate, openApp, resolvedMode, shell, update, user.operator, userSettings]);
  return { press, question: asked ? <SearchAppActionDialog request={asked} onClose={() => ask(undefined)} /> : null };
}
