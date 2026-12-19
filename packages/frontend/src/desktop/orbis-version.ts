import { parseOrbisVersion } from '@runtipi/common/schemas/orbis-release-channel';

export function formatOrbisVersion(version: string): string {
  const parsed = parseOrbisVersion(version.replace(/\+[\w.-]+$/, '').toLowerCase());
  if (parsed?.prerelease === 'rc') return parsed.iteration === 1 ? `${parsed.base} GC` : `${parsed.base} GC.${parsed.iteration}`;
  if (parsed?.prerelease === 'beta') return `${parsed.base} beta ${parsed.iteration}`;
  return version.replace(/^v(?=\d+\.\d+\.\d+(?:$|[+-]))/, '');
}

export function orbisUpdateHeading(version: string | undefined): string {
  const base = version && /^v?(\d+\.\d+\.\d+)(?:$|[+-])/.exec(version)?.[1];
  if (version && base && parseOrbisVersion(version)?.prerelease === 'rc') return `Orbis ${formatOrbisVersion(version)}`;
  return base ? `Orbis ${base}` : 'Updating Orbis';
}
