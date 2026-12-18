import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { useQuery } from '@tanstack/react-query';
import type { HostSensors, HostTelemetry } from '@runtipi/common/schemas';
import { IconBrandGithub, IconChevronRight, IconLicense } from '@tabler/icons-react';
import { useId, useState } from 'react';
import { SentinelLogo } from '@/components/orbis-logo/sentinel-logo';
import { Button } from '@/components/ui/Button';
import { InstalledVersions } from '@/components/installed-versions/installed-versions';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { useAppContext } from '@/context/app-context';
import { installedOrbisBuildOptions } from '@/desktop/orbis-release';
import { hasHttpsConnection, secureAccessPath } from '@/desktop/secure-access';
import { loadTelemetry, telemetryQueryKey } from '@/desktop/telemetry';
import { useWindowVisible } from '@/desktop/window-visibility';
import { SystemResetPanel } from '@/modules/system-reset/system-reset';
import { SentinelControllerHandoff } from '@/modules/updates/pages/sentinel-controller-handoff';
import { SentinelKeyHandoff } from '@/modules/updates/pages/sentinel-key-handoff';
import {
  localRecoveryPortal,
  recoveryAccessNeedsSignIn,
  secondaryRecoveryUnsupported,
  sentinelRecoveryAccessOptions,
  sentinelSecondaryRecoveryStatusOptions,
  sentinelStatusOptions,
} from '@/modules/updates/sentinel-status';
import './about.css';

const entryOptions = { staleTime: 5 * 60_000, refetchOnWindowFocus: false, retry: false } as const;
type HostSoftware = { osName: string | null; osVersion: string | null; dockerVersion: string | null };

function SecondaryRecoveryAccess({ active }: { active: boolean }) {
  const recovery = useQuery(sentinelSecondaryRecoveryStatusOptions(active));
  if (secondaryRecoveryUnsupported(recovery.error) || recovery.isPending) return null;
  const status = recovery.isError ? undefined : recovery.data;
  if (status?.state !== 'available-on-tailnet') return null;
  return (
    <div className="settings-about-summary">
      <div>
        <h4>Tailscale recovery</h4>
        <output>Available to approved administrators on your tailnet.</output>
      </div>
      <div className="settings-recovery-actions">
        <Button asChild variant="outline">
          <a href={status.url} target="_blank" rel="noopener noreferrer">
            Open Tailscale recovery
          </a>
        </Button>
      </div>
    </div>
  );
}

function RecoveryAccess({ active, secureConnection, localConnection }: { active: boolean; secureConnection: boolean; localConnection: boolean }) {
  const heading = useId();
  const recovery = useQuery(sentinelRecoveryAccessOptions(active));
  const access = recovery.isError ? undefined : recovery.data;
  const configured = access?.state === 'configured' ? access : undefined;
  const stage = configured?.enrollment;
  const localPortal = configured?.portalUrl === localRecoveryPortal;
  const portalReady = configured?.unitState === 'active' && stage === 'activated';
  const canOpenPortal = portalReady && (!localPortal || localConnection);
  const requiresHttps = !secureConnection && (canOpenPortal || stage === 'key-prepared');
  function recoveryLabel() {
    if (recoveryAccessNeedsSignIn(recovery.error)) return 'Sign in again to check recovery access.';
    return canOpenPortal ? 'Recovery is available even when Orbis is offline.' : 'Open Sentinel to repair or restore Orbis.';
  }

  return (
    <section id="setting-sentinel-recovery" className="settings-group settings-recovery-access" aria-labelledby={heading}>
      <div className="settings-about-summary">
        <div className="settings-about-brand">
          <SentinelLogo />
          <div>
            <h3 id={heading}>Recovery</h3>
            <output>{recoveryLabel()}</output>
          </div>
        </div>
        <div className="settings-recovery-actions">
          {!recoveryAccessNeedsSignIn(recovery.error) && configured && canOpenPortal ? (
            <>
              <Button asChild variant="outline">
                <a href={configured.portalUrl} target="_blank" rel="noopener noreferrer">
                  Offline portal
                </a>
              </Button>
              {secureConnection ? <SentinelControllerHandoff key={configured.portalUrl} active={active} portalUrl={configured.portalUrl} /> : null}
            </>
          ) : null}
          {recoveryAccessNeedsSignIn(recovery.error) ? null : (
            <Button asChild intent="primary" size="icon" className="settings-about-action">
              <a href="/recovery/" aria-label="Open Sentinel">
                <IconChevronRight size={20} aria-hidden="true" />
              </a>
            </Button>
          )}
        </div>
      </div>
      {requiresHttps ? (
        <div className="settings-recovery-guidance">
          <p>{canOpenPortal ? 'Sign in to Orbis over HTTPS to pause Orbis for recovery.' : 'Sign in over HTTPS to finish portal setup.'}</p>
          <a href={secureAccessPath}>Set up HTTPS</a>
        </div>
      ) : null}
      {secureConnection && stage === 'key-prepared' ? (
        <details>
          <summary>Continue a separate portal setup</summary>
          <p>Save your emergency key offline, then confirm the saved file.</p>
          <SentinelKeyHandoff active={active} onConfirmed={() => void recovery.refetch()} />
        </details>
      ) : null}
      <SecondaryRecoveryAccess active={active} />
    </section>
  );
}

function operatingSystemLabel(software?: HostSoftware) {
  const { osName, osVersion } = software ?? {};
  if (osName === 'Docker Desktop') return osVersion ? `Docker Desktop (Docker host OS ${osVersion})` : 'Docker Desktop (Docker host)';
  if (!osName || !osVersion) return osName || osVersion;
  return osName.includes(osVersion) ? osName : `${osName} ${osVersion}`;
}

async function readHardware<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await dashboardFetch(`/api/system/${path}`, { credentials: 'same-origin', signal });
  if (!response.ok) throw new Error('Hardware details are unavailable');
  return response.json();
}
function capacity(bytes: number | null | undefined) {
  if (!bytes || !Number.isFinite(bytes) || bytes < 0) return 'Not reported';
  const unit = bytes >= 1024 ** 4 ? 'TB' : 'GB';
  return `${(bytes / 1024 ** (unit === 'TB' ? 4 : 3)).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

export function About({
  secureConnection = typeof window !== 'undefined' && hasHttpsConnection(window.location.protocol, window.isSecureContext),
  localConnection = typeof window !== 'undefined' && ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname),
}: {
  secureConnection?: boolean;
  localConnection?: boolean;
} = {}) {
  const visible = useWindowVisible();
  const { version, user } = useAppContext();
  const [showLicences, setShowLicences] = useState(false);
  const licences = useId();
  const build = useQuery({ ...installedOrbisBuildOptions(), ...entryOptions, enabled: visible });
  const sentinel = useQuery({ ...sentinelStatusOptions(visible), refetchInterval: false });
  const installedSoftware = useQuery({
    queryKey: ['orbis-installed-software'],
    queryFn: ({ signal }) => readHardware<HostSoftware>('installed-software', AbortSignal.any([signal, AbortSignal.timeout(5000)])),
    ...entryOptions,
    enabled: visible,
  });
  const telemetry = useQuery({
    queryKey: telemetryQueryKey,
    queryFn: ({ signal }) => loadTelemetry(signal),
    ...entryOptions,
    enabled: visible,
  });
  const host = useQuery({
    queryKey: ['host-telemetry', '/api/system/host-telemetry'],
    queryFn: ({ signal }) => readHardware<HostTelemetry>('host-telemetry', signal),
    ...entryOptions,
    enabled: visible,
  });
  const sensors = useQuery({
    queryKey: ['host-sensors', '/api/system/host-sensors'],
    queryFn: ({ signal }) => readHardware<HostSensors>('host-sensors', signal),
    ...entryOptions,
    enabled: visible,
  });
  const sample = telemetry.isError ? undefined : telemetry.data;
  const devices = host.isError || !host.data?.available ? null : host.data;
  const graphics = sensors.isError || !sensors.data?.available ? null : sensors.data;
  const gpuNames = [...new Set(graphics?.gpus?.map((gpu) => [gpu.vendor, gpu.label, gpu.driver].filter(Boolean).join(' · ')))];
  const loading = 'Reading…';
  const software = installedSoftware.isError ? undefined : installedSoftware.data;
  const hostSoftware = {
    sentinel: sentinel.isPending ? loading : sentinel.isError ? null : sentinel.data?.installedVersion,
    operatingSystem: installedSoftware.isPending ? loading : operatingSystemLabel(software),
    docker: installedSoftware.isPending ? loading : software?.dockerVersion,
  };
  const facts = [
    [
      'CPU',
      telemetry.isPending
        ? loading
        : sample?.cpu?.model ||
          (sample?.cpu?.scope === 'host-proc' && sample.cpu.perCorePercent?.length
            ? `${sample.cpu.perCorePercent.length} logical processors`
            : 'Not reported'),
    ],
    ['Memory', telemetry.isPending ? loading : capacity(sample?.memory?.totalBytes)],
    [
      'Graphics',
      sensors.isPending ? loading : gpuNames.slice(0, 2).join(', ') + (gpuNames.length > 2 ? ` +${gpuNames.length - 2} more` : '') || 'Not reported',
    ],
    ['System storage', host.isPending ? loading : capacity(devices?.filesystems?.find((disk) => disk.mount === '/')?.sizeBytes)],
  ];

  return (
    <div className="settings-about">
      <div className="settings-about-sections">
        <section className="settings-group" aria-labelledby="about-software-title">
          <h3 id="about-software-title">Installed software</h3>
          <InstalledVersions
            buildNumber={build.data?.internalBuild ? `Internal ${build.data.internalBuild}` : build.data?.buildNumber}
            orbis={build.isPending ? loading : build.data?.version}
            runtipi={build.data?.runtipiCompatibility || version.current}
            host={hostSoftware}
          />
        </section>
        <section className="settings-group" aria-labelledby="about-hardware-title">
          <h3 id="about-hardware-title">Server</h3>
          <dl className="settings-about-facts">
            {facts.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
      <footer className="settings-about-links">
        <Button asChild variant="outline">
          <a href="https://github.com/twentylines" target="_blank" rel="noreferrer">
            <span className="settings-about-link-icon" aria-hidden="true">
              <IconBrandGithub size={21} stroke={1.8} />
            </span>
            <span>twentylines</span>
          </a>
        </Button>
        <Button asChild variant="outline">
          <a href="https://github.com/twentylines/orbis" target="_blank" rel="noreferrer">
            <span className="settings-about-link-icon" aria-hidden="true">
              <OrbisLogo size={24} plain />
            </span>
            <span>Orbis repository</span>
          </a>
        </Button>
        <Button variant="outline" aria-controls={licences} aria-expanded={showLicences} onClick={() => setShowLicences(!showLicences)}>
          <span className="settings-about-link-icon" aria-hidden="true">
            <IconLicense size={21} stroke={1.8} />
          </span>
          <span>Licences</span>
        </Button>
      </footer>
      <div id={licences} className="settings-about-licences" hidden={!showLicences}>
        <div>
          <strong>Open source licence</strong>
          <p>You may modify and redistribute Orbis under the GNU GPL v3. Orbis comes without warranty.</p>
          <p>© Orbis and Runtipi contributors</p>
        </div>
        <Button asChild variant="outline">
          <a href="https://github.com/twentylines/orbis/blob/main/LICENSE" target="_blank" rel="noreferrer">
            Read licence
          </a>
        </Button>
      </div>
      {user?.operator === true ? (
        <>
          <SystemResetPanel />
          <RecoveryAccess active={visible} secureConnection={secureConnection} localConnection={localConnection} />
        </>
      ) : null}
    </div>
  );
}
