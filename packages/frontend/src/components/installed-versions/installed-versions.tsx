import './installed-versions.css';
import { engineVersion } from '@runtipi/common/schemas/theme/registry';
import { orbisBuildNumber } from '@runtipi/common/schemas/orbis-release-channel';
import { orbisName } from '@/desktop/orbis-version';

const snapshotName = import.meta.env.VITE_ORBIS_SNAPSHOT_NAME;
const snapshot = typeof snapshotName === 'string' && /^[a-z0-9][a-z0-9.-]{0,79}$/i.test(snapshotName) ? snapshotName : null;

export function InstalledVersions({
  orbis,
  internalBuild,
  runtipi,
  host,
}: {
  orbis?: string;
  internalBuild?: string;
  runtipi?: string | null;
  host: { sentinel?: string | null; operatingSystem?: string | null; docker?: string | null };
}) {
  const versions = [
    ['Orbis', orbis ? orbisName(orbis).replace(/^Orbis (?=.)/, '') : 'Not reported'],
    ['Build', internalBuild ? `Internal ${internalBuild}` : orbisBuildNumber(orbis)],
    ['Live build', snapshot && `Snapshot ${snapshot}`],
    ['Runtipi base', runtipi || 'Not reported'],
    ['Daymoon Engine', engineVersion],
    ['Sentinel', host?.sentinel || 'Not reported'],
    ['Operating system', host?.operatingSystem || 'Not reported'],
    ['Docker', host?.docker || 'Not reported'],
  ] as const;
  return (
    <dl part="facts" className="installed-versions" aria-label="Installed software versions">
      {versions.map(([label, value]) =>
        value ? (
          <div key={label}>
            <dt part="facts.name">{label}</dt>
            <dd part="facts.value">{value}</dd>
          </div>
        ) : null,
      )}
    </dl>
  );
}
