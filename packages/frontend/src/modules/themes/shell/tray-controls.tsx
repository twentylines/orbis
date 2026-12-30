import { IconLogout } from '@tabler/icons-react';
import { useMemo, type ReactNode } from 'react';
import { MinimizedApps } from '@/desktop/app-launcher';
import { ClusterConnection, useClusterConnection } from '@/desktop/cluster';
import { DesktopTaskLink } from '@/desktop/desktop-task-link';
import { TrayFormContext } from '@/desktop/tray-form';
import type { TemplateHost } from '@/modules/widgets/template-view';
import type { Icons } from './pictures';

export function TrayControls({
  listed,
  logOut,
  icons,
  asset,
}: {
  listed: boolean;
  logOut?: (() => void) | undefined;
  icons: Icons;
  asset: TemplateHost['asset'];
}) {
  /** A connection that works is only worth a sign where the theme has a picture for it. */
  const quiet = useClusterConnection().state === 'connected' && !icons.connection;
  const form = useMemo(() => {
    const picture = (name: string, fallback: ReactNode) => {
      const address = icons[name] && asset(icons[name].small);
      return address ? <img src={address} alt="" draggable={false} /> : fallback;
    };
    return { picture };
  }, [icons, asset]);
  return (
    <TrayFormContext value={form}>
      {listed ? null : <MinimizedApps />}
      <DesktopTaskLink />
      {quiet ? null : <ClusterConnection />}
      {logOut ? (
        <button type="button" part="tray.item" data-tray="leave" className="shell-control" aria-label="Log out" onClick={logOut}>
          <span part="tray.item.icon">{form.picture('log-out', <IconLogout stroke={1.75} aria-hidden="true" />)}</span>
        </button>
      ) : null}
    </TrayFormContext>
  );
}
