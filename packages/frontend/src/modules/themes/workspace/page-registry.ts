import { desktopNavigation } from '@/desktop/navigation';
import { resolveSettingsSection, settingsCatalogue, settingsSections } from '@/modules/settings/helpers/settings-catalogue';
import { monitorSection, monitorSections } from '@/modules/dashboard/pages/monitor-navigation';
import { storeSection, storeSections } from '@/modules/app/pages/store-sections';
import { updateSections } from '@/modules/updates/pages/update-sections';
import { taskSections } from '@/desktop/task-sections';

export type PageLocation = { pathname: string; search: string; hash: string };
export type PageId = 'home' | 'apps' | 'store' | 'monitor' | 'updates' | 'settings' | 'tasks' | 'assistant' | 'search' | 'bin';
/** `app` is the address of the one app this window is about, "store/id". */
export type WindowTarget = { key: string; page: PageId; category?: string; app?: string; title: string };
/** What a theme says about the window of a page, of "settings.security", or of one app as "app". */
export type WindowNames = Record<string, { title?: string } | undefined>;

const pagePaths: Record<PageId, string> = {
  home: '/dashboard',
  apps: '/apps',
  store: '/app-store',
  monitor: '/monitor',
  updates: '/updates',
  settings: '/settings',
  tasks: '/tasks',
  assistant: '/ask',
  search: '/search',
  bin: '/bin',
};
export const pageIds = Object.keys(pagePaths) as PageId[];
export const pagePath = (page: PageId) => pagePaths[page];

const under = (pathname: string, path: string) => pathname === path || pathname.startsWith(`${path}/`);
export const pageAt = (pathname: string) => (pathname === '/time-machine' ? 'settings' : pageIds.find((page) => under(pathname, pagePaths[page])));
/** Pages that are in no list of pages, because they are not always there. */
const otherPages: Partial<Record<PageId, string>> = { assistant: 'Assistant', search: 'Search', bin: 'Recycle Bin' };
export const pageLabel = (page: PageId) => pageDetails(page)?.label ?? otherPages[page] ?? page;
export const pageDetails = (page: PageId) => desktopNavigation.find(({ path }) => path === pagePaths[page]);

type Categories = {
  list: readonly { id: string; label: string }[];
  current: (location: PageLocation) => string | null;
};

const namedSection = (list: Categories['list']): Categories => ({
  list,
  current: ({ search }) => new URLSearchParams(search).get('section'),
});

export const pageCategories: Partial<Record<PageId, Categories>> = {
  settings: {
    list: settingsSections,
    current: ({ pathname, search, hash }) => {
      const params = new URLSearchParams(pathname === '/time-machine' ? 'tab=backups' : search);
      const setting = params.get('setting');
      const entry = settingsCatalogue.find((item) => (setting ? item.id === setting : `#${item.anchor}` === hash));
      if (entry) return entry.section;
      return params.has('tab') ? resolveSettingsSection(params.get('tab')) : null;
    },
  },
  monitor: {
    list: monitorSections.map(({ value, label }) => ({ id: value, label })),
    current: ({ search, hash }) => {
      const requested = new URLSearchParams(search).get('section');
      return requested || hash ? monitorSection(requested, hash) : null;
    },
  },
  store: { list: storeSections, current: ({ search }) => storeSection(search) },
  updates: namedSection(updateSections),
  tasks: namedSection(taskSections),
};

/** An app whose window is its own. Its name takes the place of {app.title}. */
export const appTitle = '{app.title}';
export const appAt = (pathname: string) =>
  /^\/(?:apps\/((?!servers\/)[^/]+(?:\/[^/]+)?)|app-store\/([^/]+\/[^/]+))$/.exec(pathname)?.slice(1).find(Boolean);

export function windowTarget(location: PageLocation, opensInWindows: (page: PageId) => boolean, names: WindowNames = {}): WindowTarget | null {
  const page = pageAt(location.pathname);
  if (!page) return null;
  const app = names.app && appAt(location.pathname);
  if (app && app !== 'create') return { key: `app.${app}`, page: 'apps', app, title: names.app?.title ?? appTitle };
  const title = names[page]?.title ?? pageLabel(page);
  const categories = pageCategories[page];
  const current = categories && opensInWindows(page) ? categories.current(location) : null;
  const category = current && categories?.list.find(({ id }) => id === current);
  return category
    ? { key: `${page}.${category.id}`, page, category: category.id, title: names[`${page}.${category.id}`]?.title ?? category.label }
    : { key: page, page, title };
}
