const SEMVER_RE =
  /^\s*v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?\s*$/;

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: (number | string)[];
  version: string;
};

function parseSemver(input: string | null | undefined): ParsedSemver | null {
  if (typeof input !== 'string' || input.length > 256) return null;
  const match = SEMVER_RE.exec(input);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const prerelease = match[4] ? match[4].split('.').map((part) => (/^(?:0|[1-9]\d*)$/.test(part) ? Number(part) : part)) : [];
  const version = `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ''}`;
  return { major, minor, patch, prerelease, version };
}

export function valid(input: string | null | undefined): string | null {
  return parseSemver(input)?.version ?? null;
}

export function compare(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new TypeError(`Invalid Version: ${pa ? b : a}`);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  const al = pa.prerelease.length;
  const bl = pb.prerelease.length;
  if (al === 0 && bl === 0) return 0;
  if (al === 0) return 1;
  if (bl === 0) return -1;
  const len = Math.max(al, bl);
  for (let i = 0; i < len; i++) {
    const ai = pa.prerelease[i];
    const bi = pb.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export const lt = (a: string, b: string) => compare(a, b) < 0;
export const gt = (a: string, b: string) => compare(a, b) > 0;
export const lte = (a: string, b: string) => compare(a, b) <= 0;
export const rcompare = (a: string, b: string) => compare(b, a);
