import { BadRequestException, Injectable } from '@nestjs/common';
import { isRecord } from '@/common/values';

type Release = { tag: string; name: string; body: string; url: string; publishedAt: string | null; prerelease: boolean };
export type AppReleaseNotes = {
  /** Where every release of the app is listed. */
  project: string;
  release: Pick<Release, 'tag' | 'body' | 'url' | 'publishedAt'> | null;
};

const API = 'https://api.github.com/';
const KEEP_MS = 6 * 60 * 60_000;
const RETRY_MS = 60_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_NOTES = 64 * 1024;
const MAX_PROJECTS = 64;

export function githubProject(source: unknown): string | null {
  if (typeof source !== 'string' || source.length > 512) return null;
  const match = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?(?:[?#/].*)?$/.exec(
    source.trim(),
  );
  if (!match || /^\.{1,2}$/.test(match[2] ?? '')) return null;
  return `${match[1]}/${match[2]}`;
}

/** The numbers of a version, without what a store or a project writes around them: "v3.4.3", "version-12.2ubu2604", "release-1.31.11". */
const numbers = (version: string) => /\d+(?:\.\d+)+/.exec(version)?.[0];

export function releaseOf(releases: readonly Release[], version: string): Release | null {
  const wanted = numbers(version);
  const found = (test: (release: Release) => boolean) => releases.find((one) => !one.prerelease && test(one)) ?? releases.find(test) ?? null;
  const exact = found(({ tag }) => tag.replace(/^v/i, '') === version.replace(/^v/i, ''));
  if (exact || !wanted) return exact;
  const same = (text: string) => numbers(text) === wanted;
  // Some projects add a build number to the version that the store names.
  const longer = (text: string) => numbers(text)?.startsWith(`${wanted}.`) === true;
  return found(({ tag }) => same(tag)) ?? found(({ name }) => same(name)) ?? (wanted.split('.').length > 2 ? found(({ tag }) => longer(tag)) : null);
}

@Injectable()
export class AppReleaseNotesService {
  private readonly projects = new Map<string, { until: number; releases: Promise<Release[]> }>();

  async read(source: unknown, version: unknown): Promise<AppReleaseNotes> {
    const project = githubProject(source);
    if (!project || typeof version !== 'string' || !version || version.length > 128)
      throw new BadRequestException('Choose an app with a GitHub project.');
    const release = releaseOf(await this.releases(project), version);
    return {
      project: `https://github.com/${project}/releases`,
      release: release && { tag: release.tag, body: release.body, url: release.url, publishedAt: release.publishedAt },
    };
  }

  private releases(project: string) {
    const known = this.projects.get(project);
    if (known && known.until > Date.now()) return known.releases;
    const entry = { until: Date.now() + KEEP_MS, releases: this.load(project) };
    entry.releases.catch(() => {
      entry.until = Date.now() + RETRY_MS;
    });
    this.projects.delete(project);
    this.projects.set(project, entry);
    if (this.projects.size > MAX_PROJECTS) this.projects.delete(this.projects.keys().next().value as string);
    return entry.releases;
  }

  private async load(project: string): Promise<Release[]> {
    const signal = AbortSignal.timeout(12_000);
    const ask = (url: string) =>
      fetch(url, { redirect: 'manual', signal, headers: { 'User-Agent': 'Orbis-update-center/1', Accept: 'application/vnd.github+json' } });
    let response = await ask(`${API}repos/${project}/releases?per_page=30`);
    // A project that was renamed answers with its new address.
    const moved = [301, 302, 307, 308].includes(response.status) ? response.headers.get('location') : null;
    if (moved?.startsWith(API)) response = await ask(moved);
    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`GitHub answered with HTTP ${response.status}`);
    const text = await response.text();
    if (text.length > MAX_BYTES) throw new Error('The release list is too large.');
    const list: unknown = JSON.parse(text);
    if (!Array.isArray(list)) throw new Error('GitHub sent no release list.');
    return list.flatMap((entry): Release[] => {
      if (!isRecord(entry) || typeof entry.tag_name !== 'string' || entry.draft === true) return [];
      const url =
        typeof entry.html_url === 'string' && entry.html_url.startsWith('https://github.com/')
          ? entry.html_url
          : `https://github.com/${project}/releases`;
      return [
        {
          tag: entry.tag_name.slice(0, 200),
          name: typeof entry.name === 'string' ? entry.name.slice(0, 200) : '',
          body: typeof entry.body === 'string' ? entry.body.slice(0, MAX_NOTES) : '',
          url,
          publishedAt: typeof entry.published_at === 'string' ? entry.published_at : null,
          prerelease: entry.prerelease === true,
        },
      ];
    });
  }
}
