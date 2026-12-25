import { desktopNavigation } from '@/desktop/navigation';
import { resolveSettingsSection, settingsCatalogue, settingsSections } from '@/modules/settings/helpers/settings-catalogue';
import { monitorSection, monitorSections } from '@/modules/dashboard/pages/monitor-navigation';
import { storeSection, storeSections } from '@/modules/app/pages/store-sections';
import { updateSections } from '@/modules/updates/pages/update-sections';
import { taskSections } from '@/desktop/task-sections';

export type PageLocation = { pathname: string; search: string; hash: string };
export type PageId = 'home' | 'apps' | 'store' | 'monitor' | 'updates' | 'settings' | 'tasks';
export type WindowTarget = { key: string; page: PageId; category?: string; title: string };

const pagePaths: Record<PageId, string> = {
  home: '/dashboard',
  apps: '/apps',
  store: '/app-store',
  monitor: '/monitor',
  updates: '/updates',
  settings: '/settings',
  tasks: '/tasks',
};
export const pageIds = Object.keys(pagePaths) as PageId[];
export const pagePath = (page: PageId) => pagePaths[page];

const under = (pathname: string, path: string) => pathname === path || pathname.startsWith(`${path}/`);
export const pageAt = (pathname: string) => (pathname === '/time-machine' ? 'settings' : pageIds.find((page) => under(pathname, pagePaths[page])));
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

export function windowTarget(location: PageLocation, opensInWindows: (page: PageId) => boolean): WindowTarget | null {
  const page = pageAt(location.pathname);
  if (!page) return null;
  const title = pageDetails(page)?.label ?? page;
  const categories = pageCategories[page];
  const current = categories && opensInWindows(page) ? categories.current(location) : null;
  const category = current && categories?.list.find(({ id }) => id === current);
  return category ? { key: `${page}.${category.id}`, page, category: category.id, title: category.label } : { key: page, page, title };
}
