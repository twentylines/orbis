import { readJson } from '@/lib/dashboard-json';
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
import { loadTelemetry, telemetryQueryKey } from '@/desktop/telemetry';
import { useWindowVisible } from '@/desktop/window-visibility';
import { memorySpeed, memoryTitle } from '@/modules/dashboard/components/hardware-facts';
import { useThemed } from '@/modules/themes/theme-box';
import { SheetCard, SheetFacts } from '../components/setting-rows/sheet-rows';
import { SystemResetPanel } from '@/modules/system-reset/system-reset';
import { sentinelStatusOptions } from '@/modules/updates/sentinel-status';
import './about.css';

const entryOptions = { staleTime: 5 * 60_000, refetchOnWindowFocus: false, retry: false } as const;
type HostSoftware = { osName: string | null; osVersion: string | null; dockerVersion: string | null };

function RecoveryAccess() {
  const heading = useId();
  if (useThemed())
    return (
      <SheetCard
        id="setting-sentinel-recovery"
        heading={heading}
        title="Recovery"
        tab="Advanced"
        about="Open Sentinel to repair or restore Orbis."
        action={
          <Button asChild>
            <a href="/recovery/">Open Sentinel</a>
          </Button>
        }
      />
    );
  return (
    <section id="setting-sentinel-recovery" className="settings-group settings-recovery-access" aria-labelledby={heading}>
      <div className="settings-about-summary">
        <div className="settings-about-brand">
          <SentinelLogo />
          <div>
            <h3 id={heading}>Recovery</h3>
            <output>Open Sentinel to repair or restore Orbis.</output>
          </div>
        </div>
        <div className="settings-recovery-actions">
          <Button asChild intent="primary" size="icon" className="settings-about-action">
            <a href="/recovery/" aria-label="Open Sentinel">
              <IconChevronRight size={20} aria-hidden="true" />
            </a>
          </Button>
        </div>
      </div>
    </section>
  );
}

function operatingSystemLabel(software?: HostSoftware) {
  const { osName, osVersion } = software ?? {};
  if (osName === 'Docker Desktop') return osVersion ? `Docker Desktop (Docker host OS ${osVersion})` : 'Docker Desktop (Docker host)';
  if (!osName || !osVersion) return osName || osVersion;
  return osName.includes(osVersion) ? osName : `${osName} ${osVersion}`;
}

const readHardware = <T,>(path: string, signal: AbortSignal) => readJson<T>(`/api/system/${path}`, signal, 'Hardware details are unavailable');
function capacity(bytes: number | null | undefined) {
  if (!bytes || !Number.isFinite(bytes) || bytes < 0) return 'Not reported';
  const unit = bytes >= 1024 ** 4 ? 'TB' : 'GB';
  return `${(bytes / 1024 ** (unit === 'TB' ? 4 : 3)).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

export function About() {
  const visible = useWindowVisible();
  const themed = useThemed();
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
  const gpuNames = (graphics?.gpus ?? []).map((gpu) => gpu.label);
  const modules = devices?.hardware?.memory;
  const loading = 'Reading…';
  const software = installedSoftware.isError ? undefined : installedSoftware.data;
  const hostSoftware = {
    sentinel: sentinel.isPending ? loading : sentinel.isError ? null : sentinel.data?.installedVersion,
    operatingSystem: installedSoftware.isPending ? loading : operatingSystemLabel(software),
    docker: installedSoftware.isPending ? loading : software?.dockerVersion,
  };
  const facts: [string, string | string[]][] = [
    [
      'CPU',
      telemetry.isPending
        ? loading
        : sample?.cpu?.model ||
          (sample?.cpu?.scope === 'host-proc' && sample.cpu.perCorePercent?.length
            ? `${sample.cpu.perCorePercent.length} logical processors`
            : 'Not reported'),
    ],
    [
      'Memory',
      telemetry.isPending || host.isPending
        ? loading
        : modules
          ? [memoryTitle(modules), memorySpeed(modules)].filter(Boolean).join(', ')
          : capacity(sample?.memory?.totalBytes),
    ],
    ['Graphics', sensors.isPending ? loading : gpuNames.length ? gpuNames : 'Not reported'],
    ['System storage', host.isPending ? loading : capacity(devices?.filesystems?.find((disk) => disk.mount === '/')?.sizeBytes)],
  ];

  const versions = (
    <InstalledVersions
      internalBuild={build.data?.internalBuild}
      orbis={build.isPending ? loading : build.data?.version}
      runtipi={build.data?.runtipiCompatibility || version.current}
      host={hostSoftware}
    />
  );
  if (themed)
    return (
      <div className="setting-cards">
        <SheetCard heading="about-software-title" title="System" tab="General">
          {versions}
        </SheetCard>
        <SheetCard heading="about-hardware-title" title="Server" tab="Server">
          <SheetFacts
            facts={facts.map(([label, value]) => [label, [value].flat().map((line, index) => <div key={`${index}-${line}`}>{line}</div>)] as const)}
          />
        </SheetCard>
        <SheetCard
          heading="about-licence-title"
          title="Licence"
          tab="Licence"
          about="You may modify and redistribute Orbis under the GNU GPL v3. Orbis comes without warranty."
          action={
            <>
              <Button asChild>
                <a href="https://github.com/twentylines/orbis" target="_blank" rel="noreferrer">
                  Orbis on GitHub
                </a>
              </Button>
              <Button asChild>
                <a href="https://github.com/twentylines/orbis/blob/main/LICENSE" target="_blank" rel="noreferrer">
                  Read licence
                </a>
              </Button>
            </>
          }
        >
          <p className="sheet-about">© Orbis and Runtipi contributors</p>
        </SheetCard>
        {user?.operator === true ? (
          <>
            <RecoveryAccess />
            <SystemResetPanel />
          </>
        ) : null}
      </div>
    );
  return (
    <div className="settings-about">
      <div className="settings-about-sections">
        <section className="settings-group" aria-labelledby="about-software-title">
          <h3 id="about-software-title">Installed software</h3>
          {versions}
        </section>
        <section className="settings-group" aria-labelledby="about-hardware-title">
          <h3 id="about-hardware-title">Server</h3>
          <dl className="settings-about-facts">
            {facts.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                {[value].flat().map((line, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: Two cards of a server may have the same name.
                  <dd key={index}>{line}</dd>
                ))}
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
          <RecoveryAccess />
        </>
      ) : null}
    </div>
  );
}
