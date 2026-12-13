import './installed-versions.css';
import { formatOrbisVersion } from '@/desktop/orbis-version';

const snapshotName = import.meta.env.VITE_ORBIS_SNAPSHOT_NAME;
const snapshot = typeof snapshotName === 'string' && /^[a-z0-9][a-z0-9.-]{0,79}$/i.test(snapshotName) ? snapshotName : null;

export function InstalledVersions({
  orbis,
  buildNumber,
  runtipi,
  commit,
  imageDigest,
  signatureRequiredFrom,
  host,
}: {
  orbis?: string;
  buildNumber?: string | null;
  runtipi?: string | null;
  commit?: string | null;
  imageDigest?: string | null;
  signatureRequiredFrom?: string;
  host: { sentinel?: string | null; operatingSystem?: string | null; docker?: string | null };
}) {
  const versions = [
    ['Orbis', orbis ? formatOrbisVersion(orbis) : 'Not reported'],
    ['Build', buildNumber],
    ['Live build', snapshot && `Snapshot ${snapshot}`],
    ['Compatibility base', runtipi || 'Not reported'],
    ['Sentinel', host?.sentinel || 'Not reported'],
    ['Operating system', host?.operatingSystem || 'Not reported'],
    ['Docker', host?.docker || 'Not reported'],
    ['Commit', commit?.slice(0, 12)],
    ['Image digest', imageDigest],
    ['Publisher signatures', signatureRequiredFrom && `Required from ${formatOrbisVersion(signatureRequiredFrom)}`],
  ] as const;
  return (
    <dl className="installed-versions" aria-label="Installed software versions">
      {versions.map(([label, value]) =>
        value ? (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ) : null,
      )}
    </dl>
  );
}
