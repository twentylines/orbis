import { TailscaleSetup } from './tailscale-setup';
import { IconBrowser, IconExclamationMark, IconLoader2, IconSettings, IconShield } from '@tabler/icons-react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/Button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { DropdownMenuLabel, DropdownMenuSeparator } from '@/components/ui/DropdownMenu/DropdownMenu';
import { useAppContext } from '@/context/app-context';
import { publicSecureAccessOrigin } from './secure-access';
import { usePlatformAccess } from './platform-access-context';
import { useQuery } from '@tanstack/react-query';
import {
  accessModeLabel,
  appsOnDashboard,
  isTailscaleAddress,
  parsePrivateAppRoutes,
  privateAppAccessMessage,
  readPlatformAccess,
  tailscaleHybridCapability,
  tailscaleSettingsPath,
  tailscaleSetupMessage,
  tailscaleStatusLabel,
  tailscaleServiceAvailable,
  type AccessMode,
} from './platform-access';
import { IntegrationHead } from '@/modules/settings/containers/integration-head';
import './tailscale-access.css';

function localDashboardUrl(address: string, port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const host = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address;
    const url = new URL(`http://${host}:${port}/dashboard`);
    const hostname = url.hostname;
    const privateAddress = /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|\[f[cd][0-9a-f]{2}:)/i.test(hostname);
    return privateAddress && !isTailscaleAddress(hostname) && hostname.toLowerCase() === host.toLowerCase() ? url.href : null;
  } catch {
    return null;
  }
}

function useAccessChoices() {
  const access = usePlatformAccess();
  const { userSettings } = useAppContext();
  const mode = access.restricted ? 'tailscale' : access.status?.mode;
  const waitingForStatus = access.checking && !access.status;
  const status = waitingForStatus ? 'Checking status' : tailscaleStatusLabel(access.status);
  const privateDashboard = access.status?.dashboardUrl;
  const privateDashboardOpen = Boolean(
    privateDashboard && typeof window !== 'undefined' && new URL(privateDashboard).origin === window.location.origin,
  );
  const custom = publicSecureAccessOrigin(userSettings.domain, userSettings.sslPort);
  const customHost = custom ? new URL(custom).hostname : '';
  const localDomain = userSettings.localDomain?.toLowerCase().replace(/\.$/, '');
  const customDashboard = custom && customHost !== localDomain && !isTailscaleAddress(customHost) ? `${custom}/dashboard` : null;
  const candidates: { mode: AccessMode; url: string | null }[] = [
    { mode: 'tailscale', url: privateDashboardOpen ? null : (privateDashboard ?? null) },
    { mode: 'lan', url: localDashboardUrl(userSettings.internalIp, userSettings.port) },
    { mode: 'custom-domain', url: customDashboard },
  ];
  const choices = candidates.filter((candidate): candidate is { mode: AccessMode; url: string } =>
    Boolean(candidate.url && (candidate.mode !== mode || candidate.mode === 'tailscale')),
  );
  return { access, mode, status, waitingForStatus, privateDashboardOpen, choices };
}

function TailscaleGlyph({ connected = true }: { connected?: boolean }) {
  return (
    <svg className="desktop-tailscale-glyph" width="22" height="22" viewBox="0 0 22 22" fill="currentColor" aria-hidden="true">
      <g opacity="0.4">
        <circle cx="5" cy="5" r="2" />
        <circle cx="11" cy="5" r="2" />
        <circle cx="17" cy="5" r="2" />
        <circle cx="5" cy="17" r="2" />
        <circle cx="17" cy="17" r="2" />
      </g>
      <g opacity={connected ? 1 : 0.4}>
        <circle cx="5" cy="11" r="2" />
        <circle cx="11" cy="11" r="2" />
        <circle cx="17" cy="11" r="2" />
        <circle cx="11" cy="17" r="2" />
      </g>
    </svg>
  );
}

/** `place` is where it stands: alone, in the bar while Tailscale is used, or as a row of the server menu. */
export function TailscaleAccessControl({ place }: { place?: 'bar' | 'menu' }) {
  const { access, mode, status, waitingForStatus, privateDashboardOpen, choices } = useAccessChoices();
  if (!tailscaleServiceAvailable(access.status)) return null;
  if (place === 'bar' && !privateDashboardOpen) return null;
  let indicator: 'checking' | 'connected' | 'attention' | undefined;
  if (mode === 'tailscale') {
    if (waitingForStatus || access.status?.state === 'connecting') indicator = 'checking';
    else if (privateDashboardOpen) indicator = 'connected';
    else indicator = 'attention';
  }
  const method = indicator === 'connected' ? 'Using Tailscale' : mode ? accessModeLabel[mode] : 'Checking access';
  const statusText =
    mode === 'tailscale'
      ? access.status?.dashboardUrl && !privateDashboardOpen
        ? 'Open the verified private Dashboard'
        : status
      : `Tailscale ${status.toLowerCase()}`;
  const StatusIcon = indicator === 'checking' ? IconLoader2 : indicator === 'attention' ? IconExclamationMark : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={place ? `bar-tailscale${place === 'menu' ? ' atlas-row' : ''}` : 'desktop-icon-button desktop-tailscale-trigger'}
          data-tailscale-indicator={indicator}
          aria-label={`Tailscale access. ${method}. ${statusText}.`}
        >
          {place === 'bar' ? (
            <IconShield size={18} aria-hidden="true" />
          ) : place ? (
            <IconShield size={20} aria-hidden="true" />
          ) : (
            <TailscaleGlyph connected={indicator === 'connected'} />
          )}
          {place ? <span>Tailscale</span> : null}
          {place === 'menu' ? <small>{status}</small> : null}
          {!place && StatusIcon && (
            <span className="desktop-tailscale-indicator" aria-hidden="true">
              <StatusIcon size={10} stroke={3} />
            </span>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="tailscale-access-menu" align={place === 'menu' ? 'start' : 'end'} sideOffset={8} aria-label="Tailscale access">
        <DropdownMenuLabel className="tailscale-access-status">
          <strong>{method}</strong>
          <small>{statusText}</small>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {choices.map(({ mode: itemMode, url }) => (
          <DropdownMenuItem key={itemMode} asChild>
            <a href={url} target="_blank" rel="noopener noreferrer">
              <IconBrowser size={17} aria-hidden="true" />
              <span className="orbis-control-label">Open via {accessModeLabel[itemMode]}</span>
            </a>
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem asChild>
          <Link to={tailscaleSettingsPath}>
            <IconSettings size={17} aria-hidden="true" />
            <span className="orbis-control-label">Tailscale settings</span>
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function TailscaleAccessSettings({ operator = false }: { operator?: boolean } = {}) {
  const { access, mode, status, waitingForStatus, privateDashboardOpen, choices } = useAccessChoices();
  const node = access.status?.nativeNode;
  const hybrid = tailscaleHybridCapability(node?.version);
  const privateDashboard = access.status?.dashboardUrl;
  const settingsApps = useQuery({
    queryKey: ['orbis-platform-access', 'apps', privateDashboard],
    queryFn: ({ signal }) => readPlatformAccess('/apps', parsePrivateAppRoutes, access.sessionSignal ? [signal, access.sessionSignal] : [signal]),
    enabled: Boolean(privateDashboard) && !access.restricted,
    staleTime: 30_000,
    retry: false,
  });
  const appRoutes = access.apps ?? (privateDashboard && settingsApps.data ? appsOnDashboard(settingsApps.data.apps, privateDashboard) : undefined);
  const blockedApps = appRoutes
    ? Array.from(appRoutes.entries()).filter(
        ([, entry]) => entry.state !== 'ready' && !['no-web-interface', 'app-stopped', 'names-off'].includes(entry.reason ?? ''),
      )
    : [];
  const readyAppCount = appRoutes ? Array.from(appRoutes.values()).filter((entry) => entry.state === 'ready').length : 0;
  const guidance = privateDashboardOpen ? 'This Dashboard is open through its verified private HTTPS address.' : tailscaleSetupMessage(access.status);
  return (
    <section part="section" id="setting-tailscale" className="integration tailscale-access-settings" aria-labelledby="tailscale-access-heading">
      <IntegrationHead id="tailscale-access-heading" icon={<TailscaleGlyph />} title="Tailscale">
        <Button type="button" aria-label="Refresh status" onClick={access.refresh} loading={access.checking}>
          Refresh
        </Button>
      </IntegrationHead>
      <dl className="tailscale-access-facts">
        <div>
          <dt>Current access</dt>
          <dd>{mode ? accessModeLabel[mode] : 'Checking access'}</dd>
        </div>
        <div>
          <dt>Tailscale status</dt>
          <dd>{status}</dd>
        </div>
        {node?.hostname ? (
          <div>
            <dt>Device name</dt>
            <dd>{node.hostname}</dd>
          </div>
        ) : null}
        {node?.version ? (
          <div>
            <dt>Client version</dt>
            <dd>{node.version}</dd>
          </div>
        ) : null}
        {access.status?.state === 'connected' ? (
          <div>
            <dt>Hybrid key exchange</dt>
            <dd>
              {hybrid === 'capable'
                ? 'Supported by this host. Peer negotiation is unverified.'
                : hybrid === 'unsupported'
                  ? 'Requires a supported Tailscale release.'
                  : 'Host capability unknown.'}
            </dd>
          </div>
        ) : null}
        {node?.addresses.length ? (
          <div>
            <dt>Private IP addresses</dt>
            <dd>{node.addresses.join(', ')}</dd>
          </div>
        ) : null}
        {privateDashboard ? (
          <div>
            <dt>Private Dashboard</dt>
            <dd>
              <a href={privateDashboard} target="_blank" rel="noopener noreferrer">
                {privateDashboard}
              </a>
            </dd>
          </div>
        ) : null}
        {access.status?.keyExpiresAt ? (
          <div>
            <dt>Device key expires</dt>
            <dd>
              <time dateTime={access.status.keyExpiresAt}>{new Date(access.status.keyExpiresAt).toLocaleDateString()}</time>
            </dd>
          </div>
        ) : null}
        {privateDashboard && appRoutes ? (
          <div>
            <dt>Private apps</dt>
            <dd>
              {readyAppCount} ready
              {blockedApps.length ? ` · ${blockedApps.length} need attention` : ''}
            </dd>
          </div>
        ) : null}
      </dl>
      <p>{waitingForStatus ? 'Checking the server’s Tailscale status…' : guidance}</p>
      {blockedApps.length ? (
        <ul className="tailscale-blocked-apps" aria-label="Apps needing private access setup">
          {blockedApps.map(([urn, entry]) => (
            <li key={urn}>
              <strong>{urn.split(':')[0] ?? urn}</strong>: {privateAppAccessMessage(entry, false, false, access.status)}
            </li>
          ))}
        </ul>
      ) : null}
      {access.restricted && access.appsFailed && access.status?.dashboard === 'ready' ? (
        <p>Private app addresses could not be checked. Refresh status to try again.</p>
      ) : null}
      <div className="tailscale-access-actions">
        {choices
          .filter(({ mode: itemMode }) => itemMode !== 'tailscale')
          .map(({ mode: itemMode, url }) => (
            <Button key={itemMode} asChild>
              <a href={url} target="_blank" rel="noopener noreferrer">
                <IconBrowser size={17} aria-hidden="true" />
                <span className="orbis-control-label">Open via {accessModeLabel[itemMode]}</span>
              </a>
            </Button>
          ))}
        {operator && !privateDashboard && !waitingForStatus ? <TailscaleSetup /> : null}
      </div>
    </section>
  );
}

export function PrivateAppLaunchNotice({ message }: { message: string }) {
  return (
    <output className="tailscale-app-notice">
      {message} <Link to={tailscaleSettingsPath}>Tailscale settings</Link>
    </output>
  );
}
