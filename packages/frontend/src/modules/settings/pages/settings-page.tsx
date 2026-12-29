import './section-styles';
import { useDecided } from '@/modules/themes/active-look';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import { useDesktopPreferences } from '@/desktop/preferences';
import { OrbisMotionConfig } from '@/desktop/motion-config';
import { Suspense, useEffect, useRef } from 'react';
import { createLazy } from '@/lib/lazy-component';
import { useLocation, useNavigate, useNavigation, useSearchParams } from 'react-router';
import { DelayedRouteLoading } from '@/desktop/route-loading';
import { useWindowVisible } from '@/desktop/window-visibility';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { SettingsWorkspace } from './settings-workspace';
import { SecureAccessSetup } from '../components/secure-access/secure-access';
import { httpsSetupVisible } from '@/desktop/secure-access';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { SettingsSaveProvider } from './settings-save';
import { AppUpdatePolicyProvider } from '../containers/app-update-policy';
import { useSsh } from '../hooks/use-ssh';
import { useSettingsToggleSaving } from '../hooks/use-autosaved-toggle';
import { wholeModule } from '@/desktop/shown-modules';
import {
  resolveSettingsSection,
  settingApplies,
  settingAvailable,
  settingsLocation,
  settingsCatalogue,
  type SettingEntry,
  type SettingsSection,
} from '../helpers/settings-catalogue';
import { holdSetting, openSettingReview, revealSetting } from '../helpers/reveal-setting';

const UserSettings = createLazy(
  () => import('../containers/user-settings'),
  (module) => module.UserSettingsContainer,
);
const Security = createLazy(
  () => import('../containers/security'),
  (module) => module.SecurityContainer,
);
const Logs = createLazy(
  () => import('../containers/logs'),
  (module) => module.LogsContainer,
);
const About = createLazy(
  () => import('../containers/about'),
  (module) => module.About,
);
const Integrations = createLazy(
  () => import('../containers/host-integrations'),
  (module) => module.HostIntegrations,
);
const Appearance = createLazy(
  () => import('../containers/appearance'),
  (module) => module.Appearance,
);
const AppStores = createLazy(
  () => import('../containers/app-stores-container'),
  (module) => module.AppStoresContainer,
);
const Cluster = createLazy(
  () => import('../containers/cluster-settings'),
  (module) => module.ClusterSettings,
);
const sections = [UserSettings, Appearance, AppStores, Cluster, Security, Logs, About, Integrations];

export default function SettingsPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const navigation = useNavigation();
  const pendingLocation = navigation.location?.pathname === location.pathname ? navigation.location : undefined;
  const navigating = pendingLocation !== undefined;
  const viewParams = pendingLocation ? new URLSearchParams(pendingLocation.search) : searchParams;
  const viewHash = pendingLocation?.hash ?? location.hash;
  const { userSettings, user } = useAppContext();
  const { sessionAbortSignal } = useUserContext();
  const { syncState, cacheAvailable } = useDesktopPreferences();
  const savingToggle = useSettingsToggleSaving();
  const visible = useWindowVisible();
  const platformAccess = usePlatformAccess();
  const ssh = useSsh();
  const decided = useDecided();
  const access = {
    operator: user.operator === true,
    advanced: userSettings.advancedSettings === true,
    http: httpsSetupVisible(typeof window === 'undefined' ? '' : window.location.protocol),
    tailscale: platformAccess.detected,
    ssh: ssh.data?.available === true,
    decided,
  };
  const asked = settingsCatalogue.find(
    (entry) => entry.id === viewParams.get('setting') || (!viewParams.has('setting') && `#${entry.anchor}` === viewHash),
  );
  const target = asked && !settingApplies(asked, decided) ? settingsCatalogue.find(({ id }) => id === 'theme-packs') : asked;
  const allowedTarget = target && settingAvailable(target, access) ? target : undefined;
  const browsing = !allowedTarget && !viewParams.has('tab') && viewParams.get('secure_setup') !== '1';
  const requested =
    viewParams.get('secure_setup') === '1'
      ? access.http
        ? 'https'
        : 'security'
      : (allowedTarget?.section ?? resolveSettingsSection(viewParams.get('tab')));
  const backups = requested === 'time-machine' ? 'backups' : requested;
  const current =
    backups === 'backups' && !access.operator ? 'general' : backups === 'https' && !access.http && !access.operator ? 'security' : backups;
  useEffect(() => {
    if (!browsing) return;
    // A page that is still loading would slide in empty.
    const timer = window.setTimeout(() => {
      for (const section of sections) void section.preload();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [browsing]);
  useEffect(() => {
    if (searchParams.get('secure_setup') !== '1') return;
    const params = new URLSearchParams(searchParams);
    params.delete('secure_setup');
    params.delete('setting');
    params.set('tab', access.http ? 'https' : 'security');
    void navigate({ pathname: location.pathname, search: `?${params}`, hash: '' }, { replace: true, preventScrollReset: true });
  }, [access.http, searchParams, navigate, location.pathname]);
  const root = useRef<HTMLDivElement>(null);
  const reviewedLocation = useRef<string | null>(null);
  const reviewAction = viewParams.get('action');
  const revealGeneration = useRef(location.key);
  revealGeneration.current = location.key;
  const updateLocation = (section: SettingsSection, entry?: SettingEntry) => {
    void navigate(settingsLocation(location.pathname, location.search, section, entry), {
      preventScrollReset: true,
      flushSync: true,
      state: browsing ? { fromSettingsIndex: true } : undefined,
    });
  };
  const browse = () => {
    if (location.state?.fromSettingsIndex) void navigate(-1);
    else void navigate(location.pathname, { replace: true, preventScrollReset: true });
  };

  useEffect(() => {
    // What a theme draws stands beside this page, not inside of it.
    const element = root.current?.closest<HTMLElement>('.desktop-main[data-drawn]') ?? root.current;
    if (!element || !allowedTarget || !visible || navigating || revealGeneration.current !== location.key) return;
    let release: (() => void) | undefined;
    const reveal = () => {
      const requestedReview = allowedTarget.review?.id === reviewAction;
      if (requestedReview && reviewedLocation.current === location.key) return true;
      if (!revealSetting(element, allowedTarget, prefersReducedMotion())) return false;
      if (requestedReview && reviewAction) {
        if (!openSettingReview(element, allowedTarget, reviewAction)) return false;
        reviewedLocation.current = location.key;
      }
      release = holdSetting(element, allowedTarget);
      return true;
    };
    if (reveal()) return () => release?.();
    const observer = new MutationObserver(() => {
      if (revealGeneration.current === location.key && reveal()) observer.disconnect();
    });
    observer.observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'disabled'] });
    const timeout = window.setTimeout(() => observer.disconnect(), 5000);
    return () => {
      observer.disconnect();
      window.clearTimeout(timeout);
      release?.();
    };
  }, [allowedTarget, visible, navigating, location.key, reviewAction]);

  const loading = (
    <div className="settings-loading">
      <DelayedRouteLoading label="Loading settings…" />
    </div>
  );
  const protect = (node: React.ReactNode) =>
    user.operator === true ? node : <p className="settings-permission">An operator manages these server settings.</p>;
  const serverPanel = (section: 'general' | 'network' | 'updates' | 'backups') => (
    <Suspense fallback={loading}>
      <UserSettings.Component initialValues={userSettings} section={section} />
    </Suspense>
  );
  return (
    <OrbisMotionConfig>
      <div className="desktop-settings" ref={root}>
        <SettingsSaveProvider
          backgroundSaving={syncState === 'saving' || savingToggle}
          signal={sessionAbortSignal}
          sync={current === 'customise' ? { state: syncState, cacheAvailable } : undefined}
        >
          <AppUpdatePolicyProvider>
            <SettingsWorkspace
              current={current}
              access={access}
              browsing={browsing}
              targeted={allowedTarget !== undefined}
              whole={viewParams.get(wholeModule) === current}
              onBrowse={browse}
              onSection={(section) => updateLocation(section)}
              onSetting={(entry) => updateLocation(entry.section, entry)}
              panels={{
                general: serverPanel('general'),
                customise: (
                  <Suspense fallback={loading}>
                    <Appearance.Component />
                  </Suspense>
                ),
                store: (
                  <Suspense fallback={loading}>
                    <AppStores.Component />
                  </Suspense>
                ),
                updates: serverPanel('updates'),
                backups: serverPanel('backups'),
                'time-machine': null,
                https: (
                  <div className="setting-cards">
                    {access.http ? (
                      <div className="host-integrations settings-https" id="setting-https-setup">
                        <SecureAccessSetup />
                      </div>
                    ) : null}
                    {access.operator ? serverPanel('network') : null}
                  </div>
                ),
                security: (
                  <Suspense fallback={loading}>
                    <Security.Component totpEnabled={Boolean(user.totpEnabled)} username={user.username} />
                  </Suspense>
                ),
                cluster: protect(
                  <div id="setting-cluster-pairing">
                    <Suspense fallback={loading}>
                      <Cluster.Component />
                    </Suspense>
                  </div>,
                ),
                integrations: (
                  <Suspense fallback={loading}>
                    <Integrations.Component operator={access.operator} />
                  </Suspense>
                ),
                logs: protect(
                  <div id="setting-system-logs">
                    <Suspense fallback={loading}>
                      <Logs.Component />
                    </Suspense>
                  </div>,
                ),
                about: (
                  <Suspense fallback={loading}>
                    <About.Component />
                  </Suspense>
                ),
              }}
            />
          </AppUpdatePolicyProvider>
        </SettingsSaveProvider>
      </div>
    </OrbisMotionConfig>
  );
}
