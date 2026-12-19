import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { queryOptions } from '@tanstack/react-query';
import { gt, lte, rcompare, valid } from 'semver';
import { type OrbisReleaseChannel, parseOrbisVersion } from '@runtipi/common/schemas/orbis-release-channel';

export type OrbisRelease = {
  tag: string;
  publishedAt: string | null;
  body: string;
  url: string;
  imageManifestUrl: string | null;
  kind?: 'feature' | 'maintenance';
  priority?: 'critical';
  criticalThrough?: string;
  installedStatus?: 'deprecated' | 'critical';
  installerRequired?: true;
  minimumOtaVersion?: string;
};
export type OrbisReleaseCatalog = { releases: OrbisRelease[]; complete: boolean };
export type OrbisReleaseHistory = OrbisReleaseCatalog & { truncated: boolean; context?: OrbisRelease | null };
export type OrbisBuild = {
  version: string;
  internalBuild?: string;
  buildNumber?: string | null;
  commit: string | null;
  imageDigest: string | null;
  runtipiCompatibility: string | null;
};

export class OrbisReleaseRequestError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
  ) {
    super(orbisReleaseRequestMessage(path, status));
    this.name = 'OrbisReleaseRequestError';
  }
}

function orbisReleaseRequestMessage(path: string, status: number): string {
  const resource = path === 'build' ? 'installed Orbis build information' : 'published Orbis releases';
  if (status === 401 || status === 403) return `Your session could not read ${resource} (HTTP ${status}). Sign in again and retry.`;
  const subject = `${resource[0]?.toUpperCase()}${resource.slice(1)}`;
  const verb = path === 'build' ? 'is' : 'are';
  if (status === 404) return `${subject} ${verb} unavailable (HTTP ${status}).`;
  if (status >= 500) return `${subject} could not be checked right now (HTTP ${status}). Try again.`;
  return `${subject} could not be checked (HTTP ${status}). Try again.`;
}

export function orbisReleaseErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof OrbisReleaseRequestError) return error.message;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return 'The request took too long. Check the server connection and try again.';
  }
  if (error instanceof TypeError) return 'The server could not be reached. Check the connection and try again.';
  return fallback;
}

async function readSystem<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await dashboardFetch(`/api/system/${path}`, {
    credentials: 'same-origin',
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  if (!response.ok) throw new OrbisReleaseRequestError(path, response.status);
  return response.json();
}
const checkOnEntry = {
  staleTime: Number.POSITIVE_INFINITY,
  refetchOnMount: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retry: false,
} as const;
export const installedOrbisBuildOptions = () =>
  queryOptions({
    queryKey: ['orbis-installed-build'],
    queryFn: ({ signal }) => readSystem<OrbisBuild>('build', signal),
    ...checkOnEntry,
  });
export const orbisReleasesOptions = (channel?: OrbisReleaseChannel) =>
  queryOptions({
    queryKey: ['orbis-github-releases', channel ?? 'selected'],
    queryFn: async ({ signal }) => {
      const release = await readSystem<OrbisRelease | null>(`orbis-release${channel ? `?channel=${channel}` : ''}`, signal);
      return release ? [release] : [];
    },
    ...checkOnEntry,
  });
export const orbisUpdateNoticeOptions = (visible: boolean, channel?: OrbisReleaseChannel) =>
  queryOptions({
    ...orbisReleasesOptions(channel),
    enabled: visible,
    staleTime: 10 * 60_000,
    refetchInterval: 10 * 60_000,
    refetchIntervalInBackground: false,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
export function newerOrbisRelease(release: OrbisRelease | undefined, installed: string | undefined) {
  return Boolean(release?.imageManifestUrl && valid(release.tag) && installed && valid(installed) && gt(release.tag, installed));
}

export function availableOrbisUpdate(release: OrbisRelease | undefined, build: OrbisBuild | undefined) {
  return !release?.installerRequired && newerOrbisRelease(release, build?.version);
}

export const orbisPublishedReleasesOptions = (channel?: OrbisReleaseChannel) =>
  queryOptions({
    queryKey: ['orbis-published-releases', channel ?? 'selected'],
    queryFn: ({ signal }) => readSystem<OrbisReleaseCatalog>(`orbis-releases${channel ? `?channel=${channel}` : ''}`, signal),
    ...checkOnEntry,
  });
export const orbisReleaseHistoryOptions = (installed: string | undefined, target: string, channel?: OrbisReleaseChannel) =>
  queryOptions({
    queryKey: ['orbis-release-history', installed, target, channel ?? 'selected'],
    queryFn: ({ signal }) =>
      readSystem<OrbisReleaseHistory>(
        `orbis-release-history?${new URLSearchParams({ installed: installed ?? '', target, ...(channel ? { channel } : {}) })}`,
        signal,
      ),
    ...checkOnEntry,
    enabled: Boolean(installed && valid(installed) && valid(target) && gt(target, installed)),
  });

export function includedOrbisReleases(latest: OrbisRelease, installed: string | undefined, history: OrbisRelease[] = []): OrbisRelease[] {
  const target = valid(latest.tag);
  if (!installed || !valid(installed) || !target || !gt(target, installed)) return [latest];
  // Golden Candidate notes already cover the earlier betas and candidates for this version.
  const parsed = parseOrbisVersion(target);
  const gcBase = latest.body.trim() && parsed?.prerelease === 'rc' ? parsed.base : null;
  const releases = new Map<string, OrbisRelease>();
  for (const release of history) {
    const tag = valid(release.tag);
    if (!tag || !gt(tag, installed) || !lte(tag, target)) continue;
    if (tag !== target && gcBase && parseOrbisVersion(tag)?.base === gcBase) continue;
    releases.set(tag, release);
  }
  const known = releases.get(target);
  releases.set(target, { ...latest, kind: latest.kind ?? known?.kind, publishedAt: latest.publishedAt ?? known?.publishedAt ?? null });
  return [...releases.values()].sort((a, b) => rcompare(a.tag, b.tag));
}

export type OrbisReleaseGroup = { feature: OrbisRelease | null; revisions: OrbisRelease[] };
export function groupOrbisReleaseNotes(releases: OrbisRelease[]): OrbisReleaseGroup[] {
  const groups: OrbisReleaseGroup[] = [];
  let current: OrbisReleaseGroup = { feature: null, revisions: [] };
  for (const release of [...releases].sort((a, b) => rcompare(b.tag, a.tag))) {
    if (release.kind === 'feature') {
      if (current.feature || current.revisions.length) groups.push(current);
      current = { feature: release, revisions: [] };
    } else current.revisions.unshift(release);
  }
  if (current.feature || current.revisions.length) groups.push(current);
  return groups.reverse();
}
