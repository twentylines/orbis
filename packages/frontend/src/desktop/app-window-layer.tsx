import { AnimatePresence } from 'framer-motion';
import { createPortal } from 'react-dom';
import type { DesktopWindowBounds } from '@runtipi/common/schemas';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { OrbisMotionConfig } from './motion-config';
import { AppWindow } from './app-window';
import { AppSplitPicker } from './app-split-picker';
import { AppSplitDivider } from './app-split-divider';
import { appOpeningMode } from './app-opening';
import { appWindowRatio, parkedAppLayout, type appWindowReducer, type AppLaunchRequest, type AppWindow as WindowState } from './app-window-state';
import type { AppLaunchPreferences } from '@runtipi/common/schemas/app-launch';
import type { usePairedPlatformAccess } from './cluster-platform-access';
import './app-launcher.css';

type WindowLayerProps = {
  launchableWindows: WindowState[];
  state: Parameters<typeof appWindowRatio>[0] & Parameters<typeof parkedAppLayout>[0];
  workspace: { active?: string; pickerDismissed?: boolean };
  windowsEnabled: boolean;
  desktop: boolean;
  section: string;
  area: { x: number; y: number; width: number; height: number };
  split?: { anchor: string; partner?: string; side: 'left' | 'right' };
  ratio: number;
  detachedWindow: string | null;
  serverName: string;
  internalIp: string;
  localDomain?: string;
  sslPort?: number;
  appLaunch: AppLaunchPreferences;
  origins: React.RefObject<Map<string, { bounds: DOMRect; opacity?: number }>>;
  trayReady: boolean;
  flightTarget: (urn: string) => DOMRect | undefined;
  trayButton: (urn: string) => HTMLButtonElement | undefined;
  pairedApps: ReturnType<typeof usePairedPlatformAccess>['apps'];
  permits: (request: AppLaunchRequest) => boolean;
  permitsFrame: (request: AppLaunchRequest) => boolean;
  reportPrivateAccess: (urn: string) => void;
  remember: (request: AppLaunchRequest) => void;
  restoreFocus: (urn: string, fallback?: boolean) => void;
  remove: (urn: string, focus?: boolean) => void;
  saveBounds: (urn: string, bounds: DesktopWindowBounds) => void;
  setDetachedWindow: React.Dispatch<React.SetStateAction<string | null>>;
  dispatch: React.Dispatch<Parameters<typeof appWindowReducer>[1]>;
};

const trayMemberSelector = (urn: string) => `[data-tray-member="${CSS.escape(urn)}"]`;

export function AppWindowLayer({
  launchableWindows,
  state,
  workspace,
  windowsEnabled,
  desktop,
  section,
  area,
  split,
  ratio,
  detachedWindow,
  serverName,
  internalIp,
  localDomain,
  sslPort,
  appLaunch,
  origins,
  trayReady,
  flightTarget,
  trayButton,
  pairedApps,
  permits,
  permitsFrame,
  reportPrivateAccess,
  remember,
  restoreFocus,
  remove,
  saveBounds,
  setDetachedWindow,
  dispatch,
}: WindowLayerProps) {
  return createPortal(
    <OrbisMotionConfig>
      {launchableWindows.map((item) => (
        <AppWindow
          key={item.request.urn}
          item={item}
          active={workspace.active === item.request.urn}
          desktop={windowsEnabled}
          area={area}
          ratio={appWindowRatio(state, item)}
          serverName={serverName}
          internalIp={internalIp}
          localDomain={localDomain}
          sslPort={sslPort}
          saved={appLaunch.apps[item.request.urn]?.bounds}
          origin={origins.current.get(item.request.urn)?.bounds}
          originOpacity={origins.current.get(item.request.urn)?.opacity}
          trayReady={trayReady}
          trayTarget={() => flightTarget(item.request.urn)}
          trayElement={() => {
            const button = trayButton(item.request.urn);
            return button?.querySelector<HTMLElement>(trayMemberSelector(item.request.urn)) ?? button;
          }}
          onPlace={(mode) => {
            if (mode === 'maximized' && item.mode !== mode) publishThemeSound('window.maximise');
            const partner = [...launchableWindows]
              .reverse()
              .find(
                (candidate) =>
                  candidate.request.urn !== item.request.urn &&
                  candidate.section === item.section &&
                  candidate.status === 'visible' &&
                  candidate.request.launchUrl &&
                  appOpeningMode(appLaunch, candidate.request.urn, candidate.request.launchUrl, window.location.origin, desktop) === 'window',
              );
            dispatch({ type: 'place', urn: item.request.urn, mode, partner: partner?.request.urn });
          }}
          onFocus={() => dispatch({ type: 'focus', urn: item.request.urn })}
          onDetachChange={(detached) => setDetachedWindow((current) => (detached ? item.request.urn : current === item.request.urn ? null : current))}
          onMinimize={() => {
            publishThemeSound('window.minimise');
            dispatch({ type: 'minimize', urn: item.request.urn });
          }}
          onMinimized={() => {
            dispatch({ type: 'minimized', urn: item.request.urn });
            if (!item.automatic && !parkedAppLayout(state, item.request.urn)) restoreFocus(item.request.urn, true);
          }}
          onClose={() => {
            publishThemeSound('window.close');
            dispatch({ type: 'close', urn: item.request.urn });
          }}
          onRemoved={() => remove(item.request.urn, true)}
          onAddressChange={(url) => dispatch({ type: 'address', urn: item.request.urn, previous: item.request.launchUrl, url })}
          onTab={() => {
            const launchUrl = item.request.tabUrl ?? item.request.launchUrl;
            if (!permitsFrame({ ...item.request, launchUrl })) {
              reportPrivateAccess(item.request.urn);
              return;
            }
            window.open(launchUrl, '_blank', 'noopener,noreferrer');
            remove(item.request.urn);
          }}
          onSave={(bounds) => saveBounds(item.request.urn, bounds)}
        />
      ))}
      <AnimatePresence>
        {windowsEnabled && split && !split.partner && !workspace.pickerDismissed && detachedWindow !== split.anchor ? (
          <AppSplitPicker
            key={`${section}:${split.anchor}:${split.side}`}
            anchor={split.anchor}
            side={split.side === 'left' ? 'right' : 'left'}
            area={area}
            ratio={ratio}
            opened={launchableWindows.map(({ request }) => request)}
            pairedApps={pairedApps}
            onChoose={(request) => {
              if (!permits(request)) {
                reportPrivateAccess(request.urn);
                return;
              }
              remember(request);
              dispatch({ type: 'pair', request });
            }}
            onClose={() => {
              dispatch({ type: 'dismiss-picker' });
              restoreFocus(split?.anchor ?? '');
            }}
          />
        ) : null}
      </AnimatePresence>
      {windowsEnabled && split?.partner ? (
        <AppSplitDivider area={area} ratio={ratio} onChange={(value) => dispatch({ type: 'ratio', value })} />
      ) : null}
    </OrbisMotionConfig>,
    document.body,
  );
}
