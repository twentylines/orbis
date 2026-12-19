import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { eq, gt, lt, lte, major, rcompare, valid } from 'semver';
import {
  isPublishedOrbisReleaseTag,
  isStableOrbisReleaseTag,
  releaseAllowedOnChannel,
  type OrbisReleaseChannel,
} from '@runtipi/common/schemas/orbis-release-channel';
import {
  CORE_RELEASE_MANIFEST,
  QUALIFIED_CORE_RELEASE_MANIFEST,
  QUALIFIED_CORE_BASE,
  coreReleaseManifestUrl,
  readCoreReleaseManifest,
} from './core-release-manifest';

const REPO = 'twentylines/orbis';
const CACHE_MS = 60 * 1000;
const PENDING_RELEASE_CACHE_MS = 30 * 1000;
const CATALOG_PAGE_SIZE = 100;
const CATALOG_MAX_PAGES = 2;
const HISTORY_LIMIT = 100;

export type OrbisRelease = {
  tag: string;
  publishedAt: string | null;
  body: string;
  url: string;
  imageManifestUrl: string | null;
  kind?: 'feature' | 'maintenance';
  priority?: 'critical';
  criticalThrough?: string;
  minimumOtaVersion?: string;
  installerRequired?: true;
  installedStatus?: 'deprecated' | 'critical';
};

export type OrbisReleaseCatalog = { releases: OrbisRelease[]; complete: boolean };
export type OrbisReleaseHistory = OrbisReleaseCatalog & { truncated: boolean; context?: OrbisRelease | null };

export function withCumulativeCriticalPriority(
  target: OrbisRelease,
  installed: unknown,
  published: OrbisRelease[],
  channel: OrbisReleaseChannel,
): OrbisRelease {
  if (target.priority === 'critical' || typeof installed !== 'string' || !valid(installed) || !valid(target.tag) || !gt(target.tag, installed)) {
    return target;
  }
  if (
    target.criticalThrough &&
    isPublishedOrbisReleaseTag(target.criticalThrough) &&
    releaseAllowedOnChannel(target.criticalThrough, channel) &&
    valid(target.criticalThrough) &&
    lte(target.criticalThrough, target.tag)
  ) {
    return gt(target.criticalThrough, installed) ? { ...target, priority: 'critical' } : target;
  }
  const latestCritical = published
    .filter(
      (release) =>
        release.priority === 'critical' &&
        releaseAllowedOnChannel(release.tag, channel) &&
        valid(release.tag) &&
        gt(release.tag, installed) &&
        lte(release.tag, target.tag),
    )
    .sort((left, right) => rcompare(left.tag, right.tag))[0];
  return latestCritical ? { ...target, priority: 'critical', criticalThrough: latestCritical.tag } : target;
}

export function parseOrbisReleaseNotes(notes: string): {
  body: string;
  kind: 'feature' | 'maintenance';
  priority?: 'critical';
  criticalThrough?: string;
} {
  let body = notes.replace(/^\uFEFF/, '');
  let kind: 'feature' | 'maintenance' = 'maintenance';
  let critical = false;
  let criticalThrough: string | undefined;
  const seen = new Set<string>();
  for (let index = 0; index < 3; index++) {
    const metadata = body.match(
      /^[\t ]*<!--[\t ]*(orbis-release-kind|orbis-update-priority|orbis-critical-through):[\t ]*(feature|maintenance|critical|normal|v[^\s<>]{1,80})[\t ]*-->[\t ]*\r?\n*/,
    );
    if (!metadata || seen.has(metadata[1] as string)) break;
    if (metadata[1] === 'orbis-release-kind' && !['feature', 'maintenance'].includes(metadata[2] as string)) break;
    if (metadata[1] === 'orbis-update-priority' && !['critical', 'normal'].includes(metadata[2] as string)) break;
    if (metadata[1] === 'orbis-critical-through' && !isPublishedOrbisReleaseTag(metadata[2])) break;
    seen.add(metadata[1] as string);
    if (metadata[1] === 'orbis-release-kind') kind = metadata[2] === 'feature' ? 'feature' : 'maintenance';
    else if (metadata[1] === 'orbis-update-priority') critical = metadata[2] === 'critical';
    else criticalThrough = metadata[2];
    body = body.slice(metadata[0].length);
  }
  return {
    body: body.replace(/\n\nImage: ghcr\.io\/twentylines\/orbis@sha256:[a-f0-9]{64}\s*$/, ''),
    kind,
    ...(critical ? { priority: 'critical' as const } : {}),
    ...(criticalThrough ? { criticalThrough } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function releaseFromMetadata(value: unknown): OrbisRelease | null {
  if (
    !isRecord(value) ||
    value.draft === true ||
    typeof value.tag_name !== 'string' ||
    !isPublishedOrbisReleaseTag(value.tag_name) ||
    !valid(value.tag_name)
  ) {
    return null;
  }
  const tag = value.tag_name;
  const manifests = Array.isArray(value.assets)
    ? value.assets.filter(
        (asset: unknown) => isRecord(asset) && (asset.name === CORE_RELEASE_MANIFEST || asset.name === QUALIFIED_CORE_RELEASE_MANIFEST),
      )
    : [];
  const manifest = manifests.length === 1 && manifests[0]?.state === 'uploaded' ? manifests[0].name : null;
  return {
    tag,
    publishedAt: typeof value.published_at === 'string' && Number.isFinite(Date.parse(value.published_at)) ? value.published_at : null,
    ...parseOrbisReleaseNotes(typeof value.body === 'string' && value.body.length <= 64 * 1024 ? value.body : ''),
    url: `https://github.com/${REPO}/releases/tag/${tag}`,
    imageManifestUrl:
      manifest === CORE_RELEASE_MANIFEST || (manifest === QUALIFIED_CORE_RELEASE_MANIFEST && value.draft === false)
        ? coreReleaseManifestUrl(tag, manifest)
        : null,
  };
}

function releaseFromManifest(
  value: string,
  tag: string,
  channel: OrbisReleaseChannel,
  qualified: boolean,
): Pick<OrbisRelease, 'priority' | 'criticalThrough' | 'minimumOtaVersion'> | null {
  const releaseChannel = isStableOrbisReleaseTag(tag) ? 'stable' : 'nightly';
  let manifest: unknown;
  try {
    manifest = JSON.parse(value);
  } catch {
    return null;
  }
  if (
    !isRecord(manifest) ||
    manifest.schema !== 'orbis.release.v1' ||
    manifest.image !== `ghcr.io/${REPO}` ||
    manifest.tag !== tag ||
    typeof manifest.commit !== 'string' ||
    !/^[0-9a-f]{40}$/.test(manifest.commit) ||
    (qualified &&
      (manifest.runtipiCompatibility !== QUALIFIED_CORE_BASE ||
        manifest.installationProtocol !== 'orbis.installation-state.v1' ||
        typeof manifest.digest !== 'string' ||
        !/^sha256:[0-9a-f]{64}$/.test(manifest.digest))) ||
    !releaseAllowedOnChannel(tag, channel) ||
    (manifest.releaseChannel !== undefined && manifest.releaseChannel !== releaseChannel) ||
    (manifest.updatePriority !== undefined && manifest.updatePriority !== 'normal' && manifest.updatePriority !== 'critical')
  ) {
    return null;
  }
  const minimumOtaVersion = manifest.minimumOtaVersion;
  if (minimumOtaVersion !== undefined && (!isPublishedOrbisReleaseTag(minimumOtaVersion) || !lt(minimumOtaVersion, tag))) return null;
  const criticalThrough = manifest.criticalThrough;
  const validMarker =
    typeof criticalThrough === 'string' &&
    isPublishedOrbisReleaseTag(criticalThrough) &&
    releaseAllowedOnChannel(criticalThrough, releaseChannel) &&
    valid(criticalThrough) &&
    lte(criticalThrough, tag);
  if (criticalThrough !== undefined && criticalThrough !== null && !validMarker) return null;
  return {
    ...(minimumOtaVersion ? { minimumOtaVersion } : {}),
    ...(manifest.updatePriority === 'critical' ? { priority: 'critical' as const } : {}),
    ...(validMarker ? { criticalThrough: criticalThrough as string } : {}),
  };
}

function tagsFromAtom(feed: string): Array<{ tag: string; publishedAt: string | null }> {
  const tags: Array<{ tag: string; publishedAt: string | null }> = [];
  const entries = feed.match(/<entry>[\s\S]*?<\/entry>/g) ?? [];
  for (const entry of entries) {
    const tag = entry.match(/<id>tag:github\.com,2008:Repository\/[0-9]+\/([^<]+)<\/id>/)?.[1];
    if (!tag || !isPublishedOrbisReleaseTag(tag) || tags.some((entry) => entry.tag === tag)) continue;
    const publishedAt = entry.match(/<updated>([^<]+)<\/updated>/)?.[1] ?? null;
    tags.push({ tag, publishedAt });
    if (tags.length === 10) break;
  }
  return tags;
}

export function latestTagFromAtom(feed: string, channel: OrbisReleaseChannel = 'stable'): { tag: string; publishedAt: string | null } | null {
  return (
    tagsFromAtom(feed)
      .filter((entry) => releaseAllowedOnChannel(entry.tag, channel))
      .sort((a, b) => rcompare(a.tag, b.tag))[0] ?? null
  );
}

class ReleaseResourceError extends Error {
  constructor(readonly status: number) {
    super(`release resource returned ${status}`);
  }
}

@Injectable()
export class OrbisReleaseService {
  private cached = new Map<OrbisReleaseChannel, { value: OrbisRelease | null; expiresAt: number }>();
  private pending = new Map<OrbisReleaseChannel, Promise<OrbisRelease | null>>();
  private catalog: { value: OrbisReleaseCatalog; expiresAt: number } | null = null;
  private catalogPending: Promise<OrbisReleaseCatalog> | null = null;

  private advisory?: { expires: number; value: Promise<OrbisRelease['installedStatus']> };

  // Fetch one public map. Never send the installed version or accept remote UI text.
  installedStatus() {
    const installed = process.env.ORBIS_VERSION;
    if (!isPublishedOrbisReleaseTag(installed)) return undefined;
    if (!this.advisory || this.advisory.expires <= Date.now()) {
      const previous = this.advisory?.value;
      const value = this.request(`https://raw.githubusercontent.com/${REPO}/main/build-status.json`, 'GET', 32 * 1024, 3000)
        .then((body) => {
          const statuses: unknown = JSON.parse(body);
          if (!isRecord(statuses) || Array.isArray(statuses)) throw new Error('Invalid build notices');
          const status = statuses[installed];
          if (status === 'critical' || status === 'deprecated' || status === undefined) return status;
          throw new Error('Invalid build notice');
        })
        .catch(() => previous);
      this.advisory = { expires: Date.now() + CACHE_MS, value };
    }
    return this.advisory.value;
  }

  private async request(url: string, method: 'GET' | 'HEAD', maxBytes = 0, timeout = 12_000): Promise<string> {
    const response = await fetch(url, {
      method,
      cache: 'no-store',
      signal: AbortSignal.timeout(timeout),
      headers: { 'User-Agent': 'Orbis-update-center/1', Accept: url.startsWith('https://api.github.com/') ? 'application/vnd.github+json' : '*/*' },
    });
    if (!response.ok) throw new ReleaseResourceError(response.status);
    if (method === 'HEAD') return '';
    const body = await response.text();
    if (body.length > maxBytes) throw new Error('release resource exceeded its size limit');
    return body;
  }

  private async optional(url: string, maxBytes: number, timeout?: number): Promise<string | null> {
    try {
      return await this.request(url, 'GET', maxBytes, timeout);
    } catch (error) {
      if (error instanceof ReleaseResourceError && error.status === 404) return null;
      throw error;
    }
  }

  private async load(channel: OrbisReleaseChannel): Promise<OrbisRelease | null> {
    const cached = this.cached.get(channel);
    if (channel === 'stable') {
      try {
        const metadata = JSON.parse(await this.request(`https://api.github.com/repos/${REPO}/releases/latest`, 'GET', 1024 * 1024, 3_000));
        const release = releaseFromMetadata(metadata);
        if (release && releaseAllowedOnChannel(release.tag, channel) && release.imageManifestUrl) {
          if (release.imageManifestUrl !== coreReleaseManifestUrl(release.tag, QUALIFIED_CORE_RELEASE_MANIFEST)) return release;
          const manifest = await this.optional(release.imageManifestUrl, 16 * 1024, 3_000);
          const facts = manifest === null ? null : releaseFromManifest(manifest, release.tag, channel, true);
          if (facts) return { ...release, ...facts };
        }
      } catch (error) {
        if (error instanceof ReleaseResourceError && error.status === 404) return null;
      }
    }
    const feed = await this.request(`https://github.com/${REPO}/releases.atom`, 'GET', 512 * 1024);
    let unfinished: OrbisRelease | null = null;
    let unavailable: unknown;
    for (const latest of tagsFromAtom(feed)
      .filter((entry) => releaseAllowedOnChannel(entry.tag, channel))
      .sort((a, b) => rcompare(a.tag, b.tag))) {
      const { tag, publishedAt } = latest;
      const previous = cached?.value?.tag === tag && cached.value.imageManifestUrl ? cached.value : null;
      try {
        const notesUrl = `https://raw.githubusercontent.com/${REPO}/${tag}/releases/${tag}.md`;
        const [body, manifest] = await Promise.all([
          previous ? Promise.resolve(previous.body) : this.optional(notesUrl, 64 * 1024),
          readCoreReleaseManifest(tag, (url) => this.optional(url, 16 * 1024)),
        ]);
        const facts = manifest && releaseFromManifest(manifest.body, tag, channel, manifest.qualified);
        const installableManifest = facts && manifest ? manifest.url : null;
        if (previous) {
          if (installableManifest) return { ...previous, ...facts, imageManifestUrl: installableManifest };
          this.cached.delete(channel);
          continue;
        }
        if (body === null) continue;
        const release = {
          tag,
          publishedAt,
          ...parseOrbisReleaseNotes(body),
          ...facts,
          url: `https://github.com/${REPO}/releases/tag/${tag}`,
          imageManifestUrl: installableManifest,
        };
        if (installableManifest) return release;
        unfinished ??= release;
      } catch (error) {
        unavailable ??= error;
      }
    }
    if (unavailable) throw unavailable;
    return unfinished;
  }

  private async loadCatalog(): Promise<OrbisReleaseCatalog> {
    const releases = new Map<string, OrbisRelease>();
    let complete = false;
    for (let page = 1; page <= CATALOG_MAX_PAGES; page += 1) {
      const body = await this.request(
        `https://api.github.com/repos/${REPO}/releases?per_page=${CATALOG_PAGE_SIZE}&page=${page}`,
        'GET',
        2 * 1024 * 1024,
        3_000,
      );
      const entries: unknown = JSON.parse(body);
      if (!Array.isArray(entries) || entries.length > CATALOG_PAGE_SIZE) throw new Error('invalid release catalog');
      for (const entry of entries) {
        const release = releaseFromMetadata(entry);
        if (release && !releases.has(release.tag)) releases.set(release.tag, release);
      }
      if (entries.length < CATALOG_PAGE_SIZE) {
        complete = true;
        break;
      }
    }
    return { releases: [...releases.values()].sort((a, b) => rcompare(a.tag, b.tag)), complete };
  }

  private async catalogFromFeed(): Promise<OrbisReleaseCatalog> {
    const feed = await this.request(`https://github.com/${REPO}/releases.atom`, 'GET', 512 * 1024, 3_000);
    const tags = tagsFromAtom(feed);
    const releases: OrbisRelease[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, tags.length) }, async () => {
        while (next < tags.length) {
          const entry = tags[next++];
          if (!entry || !valid(entry.tag)) continue;
          const [body, manifest] = await Promise.all([
            this.optional(`https://raw.githubusercontent.com/${REPO}/${entry.tag}/releases/${entry.tag}.md`, 64 * 1024, 3_000),
            readCoreReleaseManifest(entry.tag, (url) => this.optional(url, 16 * 1024, 3_000)),
          ]);
          const manifestMetadata =
            manifest && releaseFromManifest(manifest.body, entry.tag, isStableOrbisReleaseTag(entry.tag) ? 'stable' : 'nightly', manifest.qualified);
          if (!manifest || !manifestMetadata) continue;
          releases.push({
            ...entry,
            ...parseOrbisReleaseNotes(body ?? ''),
            ...(manifestMetadata?.criticalThrough ? { criticalThrough: manifestMetadata.criticalThrough } : {}),
            ...(manifestMetadata?.priority ? { priority: manifestMetadata.priority } : {}),
            imageManifestUrl: manifest.url,
            url: `https://github.com/${REPO}/releases/tag/${entry.tag}`,
          });
        }
      }),
    );
    if (!releases.length) throw new Error('release catalog unavailable');
    return { releases: releases.sort((a, b) => rcompare(a.tag, b.tag)), complete: false };
  }

  private async catalogUnfiltered(): Promise<OrbisReleaseCatalog> {
    if (this.catalog && this.catalog.expiresAt > Date.now()) return this.catalog.value;
    if (!this.catalogPending) {
      this.catalogPending = this.loadCatalog()
        .catch(() => this.catalogFromFeed())
        .then((value) => {
          this.catalog = { value, expiresAt: Date.now() + CACHE_MS };
          return value;
        })
        .catch(() => {
          throw new ServiceUnavailableException('Orbis release history is temporarily unavailable.');
        })
        .finally(() => {
          this.catalogPending = null;
        });
    }
    return this.catalogPending;
  }

  async listPublished(channel: OrbisReleaseChannel = 'stable'): Promise<OrbisReleaseCatalog> {
    const catalog = await this.catalogUnfiltered();
    const releases = catalog.releases.filter((release) => releaseAllowedOnChannel(release.tag, channel));
    const target = releases[0];
    if (target) releases[0] = withCumulativeCriticalPriority(target, process.env.ORBIS_VERSION, releases, channel);
    return { ...catalog, releases };
  }

  async history(installed: unknown, target: unknown, channel: OrbisReleaseChannel = 'stable'): Promise<OrbisReleaseHistory> {
    if (
      typeof installed !== 'string' ||
      typeof target !== 'string' ||
      installed.length > 128 ||
      target.length > 128 ||
      !valid(installed) ||
      !valid(target) ||
      gt(installed, target)
    ) {
      throw new BadRequestException('Provide valid installed and target Orbis versions.');
    }
    if (!releaseAllowedOnChannel(`v${valid(target)}`, channel)) {
      throw new BadRequestException('Choose a release available on this update channel.');
    }
    if (!gt(target, installed)) return { releases: [], complete: true, truncated: false, context: null };
    const catalog = await this.listPublished(channel);
    const included = catalog.releases.filter((release) => gt(release.tag, installed) && lte(release.tag, target));
    const truncated = included.length > HISTORY_LIMIT;
    const covered = catalog.complete || catalog.releases.some((release) => lte(release.tag, installed));
    const first = included.at(-1);
    const context =
      first && first.kind !== 'feature'
        ? (catalog.releases.find((release) => release.kind === 'feature' && lte(release.tag, installed)) ?? null)
        : null;
    return {
      releases: included.slice(0, HISTORY_LIMIT),
      complete:
        !truncated && covered && included.some((release) => eq(release.tag, target)) && included.every((release) => release.body.trim().length > 0),
      truncated,
      context,
    };
  }

  async latest(channel: OrbisReleaseChannel = 'stable'): Promise<OrbisRelease | null> {
    const cached = this.cached.get(channel);
    let release: OrbisRelease | null;
    if (cached && cached.expiresAt > Date.now()) {
      release = cached.value;
    } else {
      if (!this.pending.has(channel)) {
        const pending = this.load(channel)
          .then((value) => {
            const cacheMs = value?.imageManifestUrl ? CACHE_MS : PENDING_RELEASE_CACHE_MS;
            this.cached.set(channel, { value, expiresAt: Date.now() + cacheMs });
            return value;
          })
          .catch(() => {
            const previous = this.cached.get(channel);
            if (previous) return previous.value;
            throw new ServiceUnavailableException('Orbis releases are temporarily unavailable.');
          })
          .finally(() => {
            this.pending.delete(channel);
          });
        this.pending.set(channel, pending);
      }
      release = (await this.pending.get(channel)) as OrbisRelease | null;
    }
    const installed = process.env.ORBIS_VERSION;
    if (
      release &&
      installed &&
      valid(installed) &&
      valid(release.tag) &&
      gt(release.tag, installed) &&
      (major(release.tag) !== major(installed) || (release.minimumOtaVersion && lt(installed, release.minimumOtaVersion)))
    ) {
      release = { ...release, installerRequired: true };
    }
    if (
      !release ||
      release.priority === 'critical' ||
      typeof installed !== 'string' ||
      !valid(installed) ||
      !valid(release.tag) ||
      !gt(release.tag, installed)
    ) {
      return release;
    }
    if (release.criticalThrough) return withCumulativeCriticalPriority(release, installed, [], channel);
    try {
      const catalog = await this.catalogUnfiltered();
      return withCumulativeCriticalPriority(release, installed, catalog.releases, channel);
    } catch {
      throw new ServiceUnavailableException('Orbis release priority is temporarily unavailable.');
    }
  }
}
