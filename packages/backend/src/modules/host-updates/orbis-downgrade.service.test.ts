import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { DatabaseService } from '@/core/database/database.service';
import { HostUpdatesService } from './host-updates.service';
import { migrationFingerprint, OrbisDowngradeService } from './orbis-downgrade.service';
import { AutomaticUpdatesService } from './automatic-updates.service';
import { publishedReleaseManifest } from './published-release-manifest';

const row = { created_at: '1234567890000', hash: 'a'.repeat(64) };
const fingerprint = migrationFingerprint([row]);
const target = 'v1.0.0-beta.91';
const id = '00000000-0000-4000-8000-000000000000';
const manifest = {
  schema: 'orbis.release.v1',
  image: 'ghcr.io/twentylines/orbis',
  tag: target,
  commit: 'b'.repeat(40),
  digest: `sha256:${'c'.repeat(64)}`,
  runtipiCompatibility: '4.10.1',
  installationProtocol: 'orbis.installation-state.v1',
  dataCompatibility: 'orbis.data.v1',
  accountIdentifierCompatibility: 'orbis.account-identifier.v1',
  migrationFingerprint: fingerprint,
};
describe('published release manifest channel and update priority', () => {
  it('accepts channel-matched stable/nightly manifests and supported priorities', () => {
    expect(() => publishedReleaseManifest({ ...manifest, releaseChannel: 'nightly', updatePriority: 'critical' }, target)).not.toThrow();
    expect(() =>
      publishedReleaseManifest({ ...manifest, tag: 'v1.0.0', releaseChannel: 'stable', updatePriority: 'normal' }, 'v1.0.0'),
    ).not.toThrow();
  });

  it('rejects channel mismatches and unsupported update priority values', () => {
    expect(() => publishedReleaseManifest({ ...manifest, releaseChannel: 'stable' }, target)).toThrow('release channel');
    expect(() => publishedReleaseManifest({ ...manifest, tag: 'v1.0.0', releaseChannel: 'nightly' }, 'v1.0.0')).toThrow('release channel');
    expect(() => publishedReleaseManifest({ ...manifest, updatePriority: 'urgent' }, target)).toThrow('update priority');
  });
});

describe('reviewed Orbis downgrades', () => {
  const host = mock<HostUpdatesService>();
  const automaticUpdates = mock<AutomaticUpdatesService>();
  const channels = {
    read: vi.fn(async () => ({ version: 1 as const, channel: 'nightly' as const, revision: 'initial' })),
    status: vi.fn(),
  };
  const releases = { listPublished: vi.fn(), latest: vi.fn() };
  const execute = vi.fn();
  const database = { db: { execute } } as unknown as DatabaseService;
  let service: OrbisDowngradeService;
  const status = { available: true, enrolled: true, imageMatches: true, currentTag: 'v1.0.0-beta.92', coreState: 'running', coreHealth: 'healthy' };
  beforeEach(() => {
    vi.stubEnv('ORBIS_VERSION', status.currentTag);
    vi.stubEnv('TIPI_VERSION', '4.10.1');
    host.status.mockReset();
    host.plan.mockReset();
    host.apply.mockReset();
    execute.mockReset();
    automaticUpdates.pauseForDowngrade.mockReset();
    automaticUpdates.pauseForDowngrade.mockResolvedValue(undefined);
    channels.read.mockReset().mockResolvedValue({ version: 1, channel: 'nightly', revision: 'initial' });
    releases.latest.mockReset();
    host.status.mockResolvedValue(status);
    host.plan.mockResolvedValue({
      planId: id,
      currentTag: status.currentTag,
      targetTag: target,
      targetDigest: manifest.digest,
      snapshotBytes: 1024,
      appsMustBeStopped: false,
    });
    host.apply.mockResolvedValue({ jobId: id, state: 'running' });
    execute.mockResolvedValue({ rows: [row] });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => Response.json(manifest)),
    );
    service = new OrbisDowngradeService(host, database, automaticUpdates, channels as never, releases as never);
  });

  it.each([
    ['v0.9.16-beta.1', 'update'],
    ['v0.9.16-beta.4', 'downgrade'],
  ])('reviews the exact intermediate version from %s', async (currentTag, operation) => {
    const tag = 'v0.9.16-beta.3';
    vi.stubEnv('ORBIS_VERSION', currentTag);
    host.status.mockResolvedValue({ ...status, currentTag });
    host.plan.mockResolvedValue({
      planId: id,
      currentTag,
      targetTag: tag,
      targetDigest: manifest.digest,
      snapshotBytes: 0,
      appsMustBeStopped: false,
    });
    vi.mocked(fetch).mockImplementation(async () => Response.json({ ...manifest, tag }));
    const release = { tag, imageManifestUrl: 'manifest' };
    releases.listPublished.mockResolvedValue({
      complete: true,
      releases: [
        release,
        release,
        { tag: currentTag, imageManifestUrl: 'current' },
        { ...release, tag: 'v0.9.15-beta.1' },
        { tag: 'v0.9.17' },
        { ...release, tag: 'v0.9.16-beta.10' },
      ],
    });
    expect((await service.versions()).versions.map((r) => r.tag)).toEqual(['v0.9.16-beta.10', tag]);
    await expect(service.plan('v0.9.16-beta.2', false, false, true)).rejects.toThrow('published version');
    const review = await service.plan(tag, false, false, true);
    expect(review.operation).toBe(operation);
    await expect(service.apply(id)).rejects.toThrow('same channel');
    releases.listPublished.mockResolvedValueOnce({ complete: true, releases: [] });
    await expect(service.apply(id, false, false, true)).rejects.toThrow('published version');
    expect(host.apply).not.toHaveBeenCalled();
    await service.apply(id, false, false, true);
    expect(host.apply).toHaveBeenCalledWith(id, operation === 'downgrade', false, true);
    expect(automaticUpdates.pauseForDowngrade).toHaveBeenCalledTimes(operation === 'downgrade' ? 1 : 0);
    await expect(service.apply(id, false, false, true)).rejects.toThrow('new downgrade review');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('matches the release generator canonical migration ledger', () => {
    const ledger = [{ createdAt: Number(row.created_at), hash: row.hash }];
    expect(fingerprint).toBe(`sha256:${createHash('sha256').update(JSON.stringify(ledger)).digest('hex')}`);
    for (const rows of [[], [{ ...row, hash: 'wrong' }], [row, row], [{ ...row, created_at: 'NaN' }]])
      expect(() => migrationFingerprint(rows)).toThrow();
  });
  it('reviews and rechecks before using the existing verified host transaction once', async () => {
    const plan = await service.plan(target);
    expect(plan.compatibility).toContain('Your apps and data stay');
    expect(plan.forced).toBe(false);
    expect(plan.warnings).toEqual([expect.stringContaining('paused')]);
    expect(host.plan).toHaveBeenCalledWith(target, true, false, false);
    expect(await service.apply(id)).toEqual({ jobId: id, state: 'running' });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(host.apply).toHaveBeenCalledTimes(1);
    expect(host.apply).toHaveBeenCalledWith(id, true, false, false);
    expect(automaticUpdates.pauseForDowngrade).toHaveBeenCalledTimes(1);
    await expect(service.apply(id)).rejects.toThrow('new downgrade review');
  });
  it('rejects changed database state before contacting host apply', async () => {
    await service.plan(target);
    execute.mockResolvedValue({ rows: [{ ...row, hash: 'e'.repeat(64) }] });
    await expect(service.apply(id)).rejects.toThrow('database schema');
    expect(host.apply).not.toHaveBeenCalled();
    expect(automaticUpdates.pauseForDowngrade).not.toHaveBeenCalled();
  });
  it('rejects an email-only target when a current account uses a bare username', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...manifest, accountIdentifierCompatibility: undefined }));
    execute.mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce({ rows: [{ username: 'sai' }] });
    await expect(service.plan(target)).rejects.toThrow('requires email sign-in');
    expect(host.plan).not.toHaveBeenCalled();
    expect(host.apply).not.toHaveBeenCalled();
  });
  it('rechecks account sign-in compatibility when confirming an email-only target', async () => {
    vi.mocked(fetch).mockImplementation(async () => Response.json({ ...manifest, accountIdentifierCompatibility: undefined }));
    execute
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [{ username: 'sai@example.test' }] })
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [{ username: 'sai' }] });
    await service.plan(target);
    await expect(service.apply(id)).rejects.toThrow('requires email sign-in');
    expect(host.apply).not.toHaveBeenCalled();
    expect(automaticUpdates.pauseForDowngrade).not.toHaveBeenCalled();
  });
  it('does not start a downgrade if automatic updates could not be paused safely', async () => {
    await service.plan(target);
    automaticUpdates.pauseForDowngrade.mockRejectedValueOnce(new Error('Storage is unavailable'));
    await expect(service.apply(id)).rejects.toThrow('Storage is unavailable');
    expect(host.apply).not.toHaveBeenCalled();
    await expect(service.apply(id)).rejects.toThrow('new downgrade review');
  });
  it('rejects a changed published digest or installed version on confirmation', async () => {
    await service.plan(target);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...manifest, digest: `sha256:${'f'.repeat(64)}` }));
    await expect(service.apply(id)).rejects.toThrow('installation changed');
    host.status.mockResolvedValue({ ...status, currentTag: 'v1.0.0-beta.93' });
    await expect(service.apply(id)).rejects.toThrow('being installed');
    expect(host.apply).not.toHaveBeenCalled();
  });
  it('rejects invalid direction, pending jobs, expired reviews and oversize remote responses without downtime', async () => {
    await expect(service.plan('v1.0.0-beta.93')).rejects.toThrow('earlier release');
    for (const tag of [status.currentTag, 'https://bad.invalid', null]) await expect(service.plan(tag)).rejects.toThrow('older');
    expect(host.plan).not.toHaveBeenCalled();
    host.status.mockResolvedValueOnce({ ...status, job: { id, state: 'running', targetTag: target, startedAt: Date.now() } });
    await expect(service.plan(target)).rejects.toThrow('current host update');
    vi.mocked(fetch).mockResolvedValueOnce(new Response('x'.repeat(16385)));
    await expect(service.plan(target)).rejects.toThrow('could not be verified');
    await service.plan(target);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await expect(service.apply(id)).rejects.toThrow('new downgrade review');
    expect(host.apply).not.toHaveBeenCalled();
  });
  it('rejects host plans that differ from the checked release', async () => {
    host.plan.mockResolvedValueOnce({
      planId: id,
      currentTag: status.currentTag,
      targetTag: target,
      targetDigest: 'wrong',
      snapshotBytes: 1024,
      appsMustBeStopped: false,
    });
    await expect(service.plan(target)).rejects.toThrow('release changed');
    expect(host.apply).not.toHaveBeenCalled();
  });

  it('forces schema, sign-in and base incompatibility only after an explicit matching review', async () => {
    const tag = target;
    vi.mocked(fetch).mockImplementation(async () =>
      Response.json({
        ...manifest,
        runtipiCompatibility: '4.9.0',
        migrationFingerprint: `sha256:${'d'.repeat(64)}`,
        accountIdentifierCompatibility: undefined,
      }),
    );
    execute.mockReset().mockImplementation(async () => ({ rows: execute.mock.calls.length % 2 === 1 ? [row] : [{ id: 1, username: 'sai' }] }));
    const review = await service.plan(tag, true);
    expect(review.forced).toBe(true);
    expect(review.warnings.join(' ')).toContain('database schema');
    expect(review.warnings.join(' ')).toContain('requires email sign-in');
    expect(review.warnings.join(' ')).toContain('another version of Runtipi');
    expect(review.snapshotBytes).toBe(1024);
    await expect(service.apply(id)).rejects.toThrow('same channel and force choices');
    await expect(service.apply(id, false)).rejects.toThrow('same channel and force choices');
    expect(automaticUpdates.pauseForDowngrade).not.toHaveBeenCalled();
    expect(host.apply).not.toHaveBeenCalled();
    await expect(service.apply(id, true)).resolves.toEqual({ jobId: id, state: 'running' });
    expect(automaticUpdates.pauseForDowngrade).toHaveBeenCalledTimes(1);
    expect(host.plan).toHaveBeenCalledWith(tag, true, false, false);
    expect(host.apply).toHaveBeenCalledWith(id, true, false, false);
    await expect(service.apply(id, true)).rejects.toThrow('new downgrade review');
  });

  it('allows an unknown target data contract with explicit warnings when forced', async () => {
    vi.mocked(fetch).mockImplementation(async () => Response.json({ ...manifest, dataCompatibility: undefined, migrationFingerprint: undefined }));
    await expect(service.plan(target)).rejects.toThrow('which data it can read');
    expect(host.plan).not.toHaveBeenCalled();
    const review = await service.plan(target, true);
    expect(review.warnings.join(' ')).toContain('no verified compatible data contract');
    expect(review.warnings.join(' ')).toContain('database schema');
    await expect(service.apply(id, true)).resolves.toEqual({ jobId: id, state: 'running' });
  });

  it('requires a new forced review when schema, contracts, current image or risky account state changes', async () => {
    await service.plan(target, true);
    execute.mockResolvedValueOnce({ rows: [{ ...row, hash: 'e'.repeat(64) }] });
    await expect(service.apply(id, true)).rejects.toThrow('installation changed');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...manifest, dataCompatibility: 'orbis.data.v2' }));
    await expect(service.apply(id, true)).rejects.toThrow('installation changed');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...manifest, commit: 'f'.repeat(40) }));
    await expect(service.apply(id, true)).rejects.toThrow('installation changed');
    host.status.mockResolvedValueOnce({ ...status, currentDigest: `sha256:${'e'.repeat(64)}` });
    await expect(service.apply(id, true)).rejects.toThrow('installation changed');
    expect(host.apply).not.toHaveBeenCalled();
    expect(automaticUpdates.pauseForDowngrade).not.toHaveBeenCalled();
  });

  it('does not escalate a normal review at confirmation or accept a truthy force flag', async () => {
    await service.plan(target);
    await expect(service.apply(id, true)).rejects.toThrow('same channel and force choices');
    await expect(service.plan(target, 'true' as never)).rejects.toThrow('whether to force');
    await expect(service.apply(id, 1 as never)).rejects.toThrow('whether to force');
    expect(host.apply).not.toHaveBeenCalled();
  });

  it('advertises force only for compatibility failures, never for trust failures', async () => {
    execute.mockResolvedValueOnce({ rows: [{ ...row, hash: 'e'.repeat(64) }] });
    await expect(service.plan(target)).rejects.toMatchObject({ response: { canForce: true } });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...manifest, dataCompatibility: 'unknown' }));
    await expect(service.plan(target)).rejects.toMatchObject({ response: { canForce: true } });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...manifest, runtipiCompatibility: '4.9.0' }));
    await expect(service.plan(target)).rejects.toMatchObject({ response: { canForce: true } });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...manifest, digest: 'wrong' }));
    await expect(service.plan(target)).rejects.not.toMatchObject({ response: { canForce: true } });
  });

  it('keeps release identity, a silent host, active-job and nightly guards hard when forced', async () => {
    for (const field of ['image', 'commit', 'digest', 'installationProtocol', 'tag']) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...manifest, [field]: 'wrong' }));
      await expect(service.plan(target, true)).rejects.toThrow('verified Orbis');
    }
    await expect(service.plan('v1.0.0-nightly.20261025000000.aaaaaaaa', true)).rejects.toThrow('older');
    host.status.mockResolvedValueOnce({ ...status, available: false });
    await expect(service.plan(target, true)).rejects.toThrow('not answering');
    host.status.mockResolvedValueOnce({ ...status, job: { id, state: 'recovering', targetTag: target, startedAt: Date.now() } });
    await expect(service.plan(target, true)).rejects.toThrow('current host update');
    expect(host.plan).not.toHaveBeenCalled();
    expect(host.apply).not.toHaveBeenCalled();
  });

  it('keeps backup planning and automatic-update pausing failures as hard stops when forced', async () => {
    host.plan.mockRejectedValueOnce(new Error('Snapshot unavailable'));
    await expect(service.plan(target, true)).rejects.toThrow('Snapshot unavailable');
    await service.plan(target, true);
    automaticUpdates.pauseForDowngrade.mockRejectedValueOnce(new Error('Pause unavailable'));
    await expect(service.apply(id, true)).rejects.toThrow('Pause unavailable');
    expect(host.apply).not.toHaveBeenCalled();
    await expect(service.apply(id, true)).rejects.toThrow('new downgrade review');
  });

  it('replaces an unhealthy Orbis with a working version', async () => {
    host.status.mockResolvedValue({ ...status, coreState: 'exited', coreHealth: 'unhealthy', imageMatches: false });
    await expect(service.plan(target)).resolves.toMatchObject({ targetTag: target });
  });

  it('lets any answering host change the Runtipi version and says so', async () => {
    expect(await service.releaseCompatibility(target)).toEqual({
      tag: target,
      currentRuntipiVersion: '4.10.1',
      targetRuntipiVersion: '4.10.1',
      crossesRuntipiBoundary: false,
      hostUpdateSupported: true,
      warning: null,
    });
    vi.mocked(fetch).mockResolvedValue(Response.json({ ...manifest, runtipiCompatibility: 'v9.1.0' }));
    expect(await service.releaseCompatibility(target)).toMatchObject({
      crossesRuntipiBoundary: true,
      hostUpdateSupported: true,
      warning: 'This release moves Runtipi from 4.10.1 to 9.1.0.',
    });
    host.status.mockResolvedValue({ ...status, available: false });
    vi.mocked(fetch).mockResolvedValue(Response.json(manifest));
    expect(await service.releaseCompatibility(target)).toMatchObject({ hostUpdateSupported: false });
    expect(host.plan).not.toHaveBeenCalled();
  });

  it('rejects invalid, nightly, unverified, oversize and unavailable compatibility metadata', async () => {
    for (const tag of ['../private', '', null, 'v1.0.0-nightly.20261025000000.aaaaaaaa']) {
      await expect(service.releaseCompatibility(tag)).rejects.toThrow('published');
    }
    expect(fetch).not.toHaveBeenCalled();
    for (const replacement of [{ tag: 'v1.0.0-beta.1' }, { digest: 'latest' }, { runtipiCompatibility: 'unverified' }]) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...manifest, ...replacement }));
      await expect(service.releaseCompatibility(target)).rejects.toThrow('verified');
    }
    vi.mocked(fetch).mockResolvedValueOnce(new Response('x'.repeat(16385)));
    await expect(service.releaseCompatibility(target)).rejects.toThrow('could not be verified');
    vi.mocked(fetch).mockRejectedValueOnce(new Error('Network unavailable'));
    await expect(service.releaseCompatibility(target)).rejects.toThrow('could not be verified');
    vi.stubEnv('TIPI_VERSION', '');
    await expect(service.releaseCompatibility(target)).rejects.toThrow('unavailable');
  });
});
