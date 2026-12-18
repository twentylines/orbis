import { LoggerService } from '@/core/logger/logger.service';
import { Injectable } from '@nestjs/common';
import semver from 'semver';

type News = { tag_name: string; body?: string; draft?: boolean; prerelease?: boolean; created_at: string };
async function readNews<T>(suffix: string, signal: AbortSignal) {
  const response = await fetch(`https://api.github.com/repos/runtipi/runtipi/releases${suffix}`, { signal, redirect: 'error' });
  if (!response.ok) throw new Error('Release request failed');
  return (await response.json()) as T;
}
const freshFor = 60 * 60 * 1000;
const retryAfterFailure = 60 * 1000;

type Release = { version: string; body: string };
type ReleaseSnapshot = { latest: Release; releases: Release[]; checkedAt: number };

@Injectable()
export class GithubService {
  private snapshot: ReleaseSnapshot | undefined;
  private pending: Promise<void> | undefined;
  private retryAt = 0;

  constructor(private readonly logger: LoggerService) {}

  private isFresh() {
    return this.snapshot !== undefined && Date.now() - this.snapshot.checkedAt < freshFor;
  }

  getCachedReleaseNews(current: string) {
    const snapshot = this.snapshot;
    const currentIsValid = semver.valid(current) !== null;
    return {
      current,
      latest: snapshot?.latest.version ?? current,
      body: snapshot?.latest.body ?? '',
      releases: snapshot?.releases.filter(({ version }) => currentIsValid && semver.gt(version, current)) ?? [],
      status: snapshot ? (this.isFresh() ? ('fresh' as const) : ('stale' as const)) : ('unavailable' as const),
      checkedAt: snapshot ? new Date(snapshot.checkedAt).toISOString() : null,
    };
  }

  refreshReleaseNews(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.isFresh() || Date.now() < this.retryAt) return Promise.resolve();
    this.pending = this.fetchReleaseNews().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async fetchReleaseNews() {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 3000);
    try {
      const [latest, history] = await Promise.all([
        readNews<News>('/latest', controller.signal),
        readNews<News[]>('?per_page=100', controller.signal),
      ]);
      if (!semver.valid(latest.tag_name) || !Array.isArray(history)) throw new Error('Unexpected release data');
      this.snapshot = {
        latest: { version: latest.tag_name, body: latest.body ?? '' },
        releases: history
          .filter((release) => !release.prerelease && !release.draft && semver.valid(release.tag_name))
          .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
          .map((release) => ({ version: release.tag_name, body: release.body ?? '' })),
        checkedAt: Date.now(),
      };
    } catch (error) {
      controller.abort();
      this.retryAt = Date.now() + retryAfterFailure;
      this.logger.debug('GitHub release news is temporarily unavailable', error);
    } finally {
      clearTimeout(deadline);
    }
  }
}
