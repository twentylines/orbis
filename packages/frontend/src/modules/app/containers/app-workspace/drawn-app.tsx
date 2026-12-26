import { lastPortChange } from '@/desktop/port-changes';
import type { AppUrn } from '@runtipi/common/types';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';
import { useAppContext } from '@/context/app-context';
import { appDestinations } from '@/desktop/app-destinations';
import { useOpenedApps } from '@/desktop/app-launcher';
import { primaryAppAddress } from '@/desktop/app-opening';
import type { PageModule } from '@/desktop/page-modules';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { taskStep, workingApps, workingStates } from '@/desktop/app-task';
import { useTasks } from '@/desktop/tasks';
import { useDesktopPreferences } from '@/desktop/preferences';
import { ShownModules, useShownModules } from '@/desktop/shown-modules';
import { appRow } from '@/modules/themes/templates/theme-scope';
import { hasAppUpdate, type InstalledApp } from '@/modules/widgets/template-actions';
import { extractAppUrn } from '@/utils/app-helpers';
import { AppJobProgress } from '../../components/app-job-progress/app-job-progress';
import { AppSource, useStoreName } from '../../components/app-source/app-source';
import { AppCatalogueDetails } from '../../components/store-discover/app-catalogue-details';
import { UnfinishedUpdate } from '../../components/unfinished-update/unfinished-update';
import { AppActions } from '../app-actions/app-actions';
import { useAppPanels } from '../app-details-tabs/app-details-tabs';
import { appSections } from './app-sections';
import type { Props } from './app-workspace';

/** The window of one app as a theme draws it. The addresses are those of the tabs of Orbis. */
export default function DrawnApp({ info, app, metadata }: Props) {
  const { userSettings, user } = useAppContext();
  const { preferences } = useDesktopPreferences();
  const { t } = useTranslation();
  const access = usePlatformAccess();
  const opened = useOpenedApps();
  const location = useLocation();
  const navigate = useNavigate();
  const { metaTabId, installed, panels } = useAppPanels({ info, app, metadata });
  const source = useStoreName(info.urn);
  const tab = new URLSearchParams(location.search).get('tab');
  const current = appSections.find((section) => section.tab && (section.tab === 'meta' ? metaTabId : section.tab) === tab)?.id ?? null;
  const shown = useShownModules('app', current);
  const addressOf = (id: string) => {
    const section = appSections.find((entry) => entry.id === id);
    return section?.tab ? `${location.pathname}?tab=${section.tab === 'meta' ? metaTabId : section.tab}` : location.pathname;
  };
  const tasks = useTasks().data?.tasks;
  const notice = app ? lastPortChange(tasks, info.urn, info.name, app.port) : undefined;
  const task = workingApps(tasks).get(info.urn);
  if (!shown) return null;

  const isUserApp = extractAppUrn(info.urn as AppUrn).appStoreId === '_user';
  const found = app && installed ? ({ info, app, metadata } as unknown as InstalledApp) : undefined;
  const here = found && appRow(found, { t, opened, pinned: preferences.workspace.pinnedApps, task });
  const [category] = info.categories ?? [];
  const address = found && primaryAppAddress(appDestinations(found, userSettings, window.location.hostname, access), window.location.origin);
  const notices = {
    working: workingStates.includes(app?.status ?? ''),
    settled: app?.status === 'running' || app?.status === 'stopped',
  };
  const contents: Record<(typeof appSections)[number]['id'], () => React.ReactNode> = {
    notices: () => (
      <>
        {notices.working ? <AppJobProgress key={`${user.id}:${info.urn}`} owner={String(user.id)} appUrn={info.urn} /> : null}
        {notices.settled ? <UnfinishedUpdate appUrn={info.urn} name={info.name} /> : null}
        {notice ? (
          <div className="app-workspace-notices">
            <span>{notice}</span>
          </div>
        ) : null}
        {app?.pendingRestart ? (
          <div className="app-workspace-notices">
            <span>Configuration changed · restart required</span>
          </div>
        ) : null}
        {installed ? null : <AppSource urn={info.urn} />}
      </>
    ),
    actions: () => (
      <div className="app-workspace-controls">
        <AppActions app={app} metadata={metadata} info={info} localDomain={userSettings.localDomain} sslPort={userSettings.sslPort} />
      </div>
    ),
    about: () => (
      <>
        <AppCatalogueDetails info={info} />
        {panels.meta}
      </>
    ),
    details: () => panels.info,
    resources: () => panels.resources,
    operations: () => panels.operations,
    backups: () => panels.backups,
    logs: () => panels.logs,
    files: () => panels['user-config'],
  };
  return (
    <ShownModules
      page="app"
      shown={shown}
      modules={appSections.map(
        ({ id, label, always }): PageModule => ({
          id,
          label: id === 'about' && isUserApp ? t('APP_DETAILS_NOTES') : label,
          available: installed || Boolean(always),
          headed: id === 'notices' || id === 'actions',
          ...(id === 'notices' && { urgent: true }),
          render: contents[id],
        }),
      )}
      current={current}
      open={(id) => void navigate(addressOf(id))}
      back={{ label: info.name, run: () => void navigate(location.pathname) }}
      address={addressOf}
      app={{
        urn: info.urn,
        values: {
          'app.title': info.name,
          'app.icon': info.urn,
          'app.detail': info.short_desc || undefined,
          'app.status': here?.status ?? 'missing',
          'app.state': here?.state ?? 'Not installed',
          'app.category': here?.category ?? (category && t(`APP_CATEGORY_${category.toUpperCase()}`, { defaultValue: category })),
          'app.version': info.version || undefined,
          'app.latest': found && hasAppUpdate(found) ? metadata.latestDockerVersion || `revision ${metadata.latestVersion}` : undefined,
          'app.author': info.author || undefined,
          'app.source': isUserApp ? 'Custom app' : source,
          'app.address': app?.status === 'running' ? address : undefined,
          'app.installed': installed,
          'app.running': app?.status === 'running',
          'app.stopped': app?.status === 'stopped',
          'app.update': Boolean(found && hasAppUpdate(found)),
          'app.busy': Boolean(task),
          'app.step': task && taskStep(task),
          'app.percent': task?.percent,
          'app.pinned': preferences.workspace.pinnedApps.includes(info.urn),
          'app.openable': app?.status === 'running' && Boolean(address),
        },
      }}
    />
  );
}
