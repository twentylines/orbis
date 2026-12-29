import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppReleaseNotesService, githubProject, releaseOf } from './app-release-notes.service';

const release = (tag: string, more = {}) => ({ tag, name: tag, body: `Notes of ${tag}`, url: '', publishedAt: null, prerelease: false, ...more });
const answer = (tag: string, more = {}) => ({
  tag_name: tag,
  name: tag,
  body: `Notes of ${tag}`,
  html_url: `https://github.com/a/b/releases/tag/${tag}`,
  ...more,
});

afterEach(() => vi.unstubAllGlobals());

describe('changelogs of apps', () => {
  it('accept only projects on GitHub', () => {
    expect(githubProject('https://github.com/immich-app/immich')).toBe('immich-app/immich');
    expect(githubProject('http://github.com/a/b.git')).toBe('a/b');
    expect(githubProject('https://github.com/a/b/tree/main')).toBe('a/b');
    for (const source of [
      'https://github.com/a',
      'https://github.com/a/..',
      'https://gitlab.com/a/b',
      'https://github.com.evil.test/a/b',
      'https://x@evil.test/github.com/a/b',
      42,
    ])
      expect(githubProject(source)).toBeNull();
  });

  it('find the version that a store writes in its own way', () => {
    const list = [
      release('v3.4.4-rc.1', { prerelease: true }),
      release('v3.4.3'),
      release('v13.4.3'),
      release('release-1.31.11'),
      release('v3.2.1.5871'),
      release('v12.2'),
    ];
    expect(releaseOf(list, '3.4.3')?.tag).toBe('v3.4.3');
    expect(releaseOf(list, '1.31.11')?.tag).toBe('release-1.31.11');
    expect(releaseOf(list, '3.2.1')?.tag).toBe('v3.2.1.5871');
    expect(releaseOf(list, 'version-12.2ubu2604')?.tag).toBe('v12.2');
    for (const version of ['latest', '2', '3.4', '4.3']) expect(releaseOf(list, version)).toBeNull();
  });

  it('prefer a release over a candidate of the same version', () => {
    expect(releaseOf([release('v35.0.4rc3', { prerelease: true }), release('v35.0.4')], '35.0.4')?.tag).toBe('v35.0.4');
  });

  it('ask GitHub once for a project and follow it to a new name', async () => {
    const ask = vi.fn(async (url: string) =>
      url.includes('/repos/')
        ? new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/7/releases?per_page=30' } })
        : Response.json([answer('v2.0.0', { draft: true }), answer('v1.1.0'), answer('v1.0.0')]),
    );
    vi.stubGlobal('fetch', ask);
    const service = new AppReleaseNotesService();
    const source = 'https://github.com/a/b';
    expect((await service.read(source, '1.1.0')).release?.body).toBe('Notes of v1.1.0');
    expect((await service.read(source, '1.0.0')).release?.tag).toBe('v1.0.0');
    expect(await service.read(source, '2.0.0')).toEqual({ project: 'https://github.com/a/b/releases', release: null });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('never leave GitHub for a redirect', async () => {
    const ask = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }));
    vi.stubGlobal('fetch', ask);
    await expect(new AppReleaseNotesService().read('https://github.com/a/b', '1.0.0')).rejects.toThrow('HTTP 302');
    expect(ask).toHaveBeenCalledOnce();
  });
});
