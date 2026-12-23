import { orbisBuildNumber, parseOrbisVersion } from '@runtipi/common/schemas/orbis-release-channel';

const storageKey = 'orbis-release-names-v1';
const names = new Map<string, string>();
const key = (version: string) => version.replace(/^v/, '');

function savedNames(): [string, string][] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(saved)
      ? saved.filter((entry) => Array.isArray(entry) && entry.length === 2 && entry.every((part) => typeof part === 'string'))
      : [];
  } catch {
    return [];
  }
}

// The update screen reloads while the server is away, so a name has to outlive the page.
export function rememberOrbisName(version: string | undefined, name: string | null | undefined) {
  if (!version || !name || names.get(key(version)) === name) return;
  names.set(key(version), name);
  try {
    const others = savedNames().filter(([saved]) => saved !== key(version));
    localStorage.setItem(storageKey, JSON.stringify([...others, [key(version), name]].slice(-12)));
  } catch {
    /* The name is still known on this page. */
  }
}

export function formatOrbisVersion(version: string): string {
  const build = orbisBuildNumber(version);
  if (build) return `Build ${build}`;
  const parsed = parseOrbisVersion(version.replace(/\+[\w.-]+$/, '').toLowerCase());
  if (parsed?.prerelease === 'rc') return parsed.iteration === 1 ? `${parsed.base} GC` : `${parsed.base} GC.${parsed.iteration}`;
  if (parsed?.prerelease === 'beta') return `${parsed.base} beta ${parsed.iteration}`;
  return version.replace(/^v(?=\d+\.\d+\.\d+(?:$|[+-]))/, '');
}

/** Tells one release from another in a sentence. */
export function orbisRelease(version: string): string {
  const build = orbisBuildNumber(version);
  return build ? `Orbis build ${build}` : `Orbis ${formatOrbisVersion(version)}`;
}

/** What a release is called. Previews share a name and differ in their build. */
export function orbisName(version: string): string {
  const name = names.get(key(version)) ?? savedNames().find(([saved]) => saved === key(version))?.[1];
  return name ?? (orbisBuildNumber(version) ? 'Orbis Preview' : orbisRelease(version));
}

export function orbisUpdateHeading(version: string | undefined): string {
  if (!version || !/^v?\d+\.\d+\.\d+(?:$|[+-])/.test(version)) return 'Updating Orbis';
  return orbisName(version).replace(/ beta \d+$/, '');
}
