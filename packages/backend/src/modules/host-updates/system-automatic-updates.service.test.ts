import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BadRequestException, HttpException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MonitoringActivityService } from '@/core/monitoring/monitoring-activity.service';
import { AutomaticUpdatesService } from './automatic-updates.service';

const refreshId = '00000000-0000-4000-8000-000000000001';
const installId = '00000000-0000-4000-8000-000000000002';
const candidate = {
  name: 'orbis-proof:arm64',
  installedVersion: '1',
  candidateVersion: '2',
  downloadBytes: 500,
  security: false,
  sources: [{ origin: 'QA', archive: 'stable', site: 'localhost', trusted: true }],
};
const inventory = { available: true, manager: 'apt', packageCount: 1, packages: [candidate] };
const healthy = {
  available: true,
  enrolled: true,
  imageMatches: true,
  coreState: 'running',
  coreHealth: 'healthy',
  currentTag: 'v0.1.0-beta.98',
  automaticPackages: { available: true, reason: null },
  job: null,
};
const globalSettings = { orbis: { enabled: false, mode: 'idle' }, schedule: { time: '03:00', timezone: 'UTC' } };

describe('opt-in scheduled system updates', () => {
  let directory: string;
  let automatic: AutomaticUpdatesService;
  let activity: MonitoringActivityService;
  const host = {
    status: vi.fn(),
    packages: vi.fn(),
    packageJob: vi.fn(),
    packageRefresh: vi.fn(),
    packagePlan: vi.fn(),
    packageApply: vi.fn(),
    plan: vi.fn(),
    apply: vi.fn(),
  };
  const config = { get: vi.fn() };
  const apps = { getApps: vi.fn(), getAppByUrn: vi.fn() };
  const marketplace = { getAppUpdateInfo: vi.fn() };
  const releases = { latest: vi.fn() };
  const channels = { read: vi.fn(async () => ({ version: 1 as const, channel: 'nightly' as const, revision: 'initial' })) };
  const lifecycle = { updateApp: vi.fn() };
  const create = () =>
    new AutomaticUpdatesService(
      config as never,
      host as never,
      releases as never,
      activity,
      apps as never,
      marketplace as never,
      lifecycle as never,
      { warn: vi.fn() } as never,
      channels as never,
    );
  const file = (name = 'system.json') => path.join(directory, 'state/automatic-updates', name);
  const ready = async (time = '03:00') => {
    await automatic.updateSystem({ enabled: true, schedule: { time } });
    vi.setSystemTime(Date.now() + 11 * 60_000);
  };
  const reload = async () => {
    automatic.onModuleDestroy();
    automatic = create();
    await automatic.onModuleInit();
    vi.setSystemTime(Date.now() + 11 * 60_000);
  };
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-25T03:05:00Z'));
    vi.stubEnv('ORBIS_VERSION', healthy.currentTag);
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-system-schedule-')));
    config.get
      .mockReset()
      .mockImplementation((key: string) => (key === 'directories' ? { dataDir: directory } : key === 'userSettings' ? { timeZone: 'UTC' } : false));
    for (const fn of Object.values(host)) fn.mockReset();
    host.status.mockResolvedValue(healthy);
    host.packages.mockResolvedValue(inventory);
    host.packageRefresh.mockResolvedValue({ jobId: refreshId, state: 'queued' });
    host.packageJob.mockResolvedValue({ available: true, job: { id: refreshId, kind: 'refresh', state: 'complete' } });
    host.packagePlan.mockResolvedValue({ planId: installId, selected: [candidate], operations: [{ ...candidate, action: 'upgrade' }] });
    host.packageApply.mockResolvedValue({ jobId: installId, state: 'queued' });
    apps.getApps.mockReset().mockResolvedValue([]);
    apps.getAppByUrn.mockReset().mockResolvedValue({ status: 'running', version: 1, ignoredVersion: null });
    marketplace.getAppUpdateInfo.mockReset().mockResolvedValue({ latestVersion: 2 });
    releases.latest.mockReset();
    lifecycle.updateApp.mockReset();
    activity = new MonitoringActivityService();
    automatic = create();
    await automatic.onModuleInit();
  });
  afterEach(async () => {
    automatic.onModuleDestroy();
    activity.onModuleDestroy();
    await fs.rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('reads the disabled default without a timer or settings file, and an idle schedule never asks the host', async () => {
    expect(await automatic.readSystem()).toMatchObject({ settings: { enabled: false }, shared: globalSettings.schedule, unsupported: null });
    host.status.mockClear();
    await automatic.tick();
    expect(vi.getTimerCount()).toBe(0);
    expect(host.status).not.toHaveBeenCalled();
    await expect(fs.stat(file())).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('starts the existing timer with system-only opt-in and completes one refresh then one pinned installation', async () => {
    await ready();
    expect(vi.getTimerCount()).toBe(1);
    await Promise.all(Array.from({ length: 5 }, () => automatic.tick()));
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    expect(host.packageApply).not.toHaveBeenCalled();
    await automatic.tick();
    expect(host.packagePlan).toHaveBeenCalledExactlyOnceWith([candidate.name]);
    expect(host.packageApply).toHaveBeenCalledExactlyOnceWith(installId);
    host.packageJob.mockResolvedValue({ job: { id: installId, state: 'complete', rebootRequired: true } });
    await automatic.tick();
    await automatic.tick();
    expect((await automatic.readSystem()).lastAttempt).toMatchObject({ state: 'complete', message: expect.stringContaining('manually') });
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    expect(host.packageApply).toHaveBeenCalledTimes(1);
    expect(releases.latest).not.toHaveBeenCalled();
    expect(lifecycle.updateApp).not.toHaveBeenCalled();
  });
  it('installs what is ready when other packages are held back, and rests when nothing is', async () => {
    const held = { ...candidate, name: 'held-back', ready: false };
    host.packages.mockResolvedValue({ ...inventory, packageCount: 2, packages: [{ ...candidate, ready: true }, held] });
    await ready();
    await automatic.tick();
    await automatic.tick();
    expect(host.packagePlan).toHaveBeenCalledExactlyOnceWith([candidate.name]);
    expect(host.packageApply).toHaveBeenCalledExactlyOnceWith(installId);
  });
  it('does not wait for a failed Orbis update, and a held package alone is no failure', async () => {
    host.status.mockResolvedValue({ ...healthy, job: { state: 'failed' } });
    host.packages.mockResolvedValue({ ...inventory, packages: [{ ...candidate, ready: false }] });
    await ready();
    await automatic.tick();
    await automatic.tick();
    expect(host.packagePlan).not.toHaveBeenCalled();
    expect(await automatic.readSystem()).toMatchObject({ settings: { enabled: true }, lastAttempt: { state: 'no-update' } });
  });
  it('uses its independent configured time while browsers are active, rather than the apps time or Orbis-only idle scheduling', async () => {
    await automatic.update({ ...globalSettings, schedule: { time: '05:00', timezone: 'UTC' } });
    await ready('04:00');
    const disconnect = activity.connect();
    await automatic.tick();
    expect(host.packageRefresh).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-10-25T04:01:00Z'));
    await automatic.tick();
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    disconnect();
  });
  it('uses the current server timezone for the system schedule even when stored policy used another zone', async () => {
    await automatic.update({ ...globalSettings, schedule: { time: '05:00', timezone: 'UTC' } });
    await ready('05:00');
    config.get.mockImplementation((key: string) =>
      key === 'directories' ? { dataDir: directory } : key === 'userSettings' ? { timeZone: 'Asia/Singapore' } : false,
    );
    vi.setSystemTime(new Date('2026-10-25T20:45:00Z'));
    await automatic.tick();
    expect(host.packageRefresh).not.toHaveBeenCalled();
    expect((await automatic.readSystem()).shared).toEqual({ time: '05:00', timezone: 'Asia/Singapore' });
    vi.setSystemTime(new Date('2026-10-25T21:00:00Z'));
    await automatic.tick();
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    expect((await automatic.readSystem()).lastAttempt?.slot).toBe('2026-10-26/05:00/Asia/Singapore');
    expect((await automatic.read()).settings.orbis.enabled).toBe(false);
  });
  it.each([
    { phase: 'refresh', state: 'failed', enabled: true },
    { phase: 'install', state: 'interrupted', enabled: false },
  ])('gives up a $phase that cannot be read for an hour, so that app updates go on', async ({ phase, state, enabled }) => {
    lifecycle.updateApp.mockResolvedValue({ requestId: 'app-job' });
    apps.getApps.mockResolvedValue([{ appName: 'media', appStoreSlug: 'store', status: 'running', version: 1 }]);
    await automatic.update({ orbis: { enabled: false, mode: 'idle' }, apps: { enabled: true }, schedule: { time: '03:00' } });
    await ready();
    await automatic.tick();
    if (phase === 'install') await automatic.tick();
    const lost = new HttpException('The Orbis host service sent more than Orbis accepts.', 503);
    const running = { job: { id: phase === 'refresh' ? refreshId : installId, ...(phase === 'refresh' ? { kind: phase } : {}), state: 'running' } };
    const attemptIn = async (minutes: number) => {
      vi.setSystemTime(Date.now() + minutes * 60_000);
      await automatic.tick();
      return (await automatic.readSystem()).lastAttempt?.state;
    };
    host.packageJob.mockRejectedValue(lost);
    expect(await attemptIn(1)).toBe('accepted');
    expect(await attemptIn(50)).toBe('accepted');
    host.packageJob.mockResolvedValue(running);
    expect(await attemptIn(20)).toBe('accepted');
    host.packageJob.mockRejectedValue(lost);
    expect(await attemptIn(1)).toBe('accepted');
    expect(await attemptIn(59)).toBe('accepted');
    expect(await attemptIn(1)).toBe(state);
    expect(await automatic.readSystem()).toMatchObject({
      settings: { enabled },
      lastAttempt: { message: expect.stringContaining('for an hour. The Orbis host service sent more than Orbis accepts.') },
    });
    expect(lifecycle.updateApp).not.toHaveBeenCalled();
    await automatic.tick();
    expect(lifecycle.updateApp).toHaveBeenCalledTimes(1);
  });
  it.each(['queued', 'running'])('waits for the exact refresh job while it is %s', async (state) => {
    await ready();
    await automatic.tick();
    host.packageJob.mockResolvedValue({ job: { id: refreshId, kind: 'refresh', state } });
    await automatic.tick();
    expect(host.packagePlan).not.toHaveBeenCalled();
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
  });
  it.each([
    null,
    { id: installId, kind: 'refresh', state: 'complete' },
    { id: refreshId, kind: 'refresh', state: 'failed' },
    { id: refreshId, kind: 'refresh', state: 'interrupted' },
    { id: refreshId, state: 'complete' },
  ])('tries again the next day after a missing, replaced, failed or wrong-kind refresh %j', async (job) => {
    await ready();
    await automatic.tick();
    host.packageJob.mockResolvedValue({ job });
    await automatic.tick();
    await automatic.tick();
    expect(await automatic.readSystem()).toMatchObject({
      settings: { enabled: true },
      lastAttempt: { state: 'failed', message: expect.stringContaining('tries again tomorrow') },
    });
    expect(host.packageApply).not.toHaveBeenCalled();
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-10-26T03:05:00Z'));
    await automatic.tick();
    expect(host.packageRefresh).toHaveBeenCalledTimes(2);
  });
  it('does not adopt an unrelated job after an unconfirmed refresh dispatch, including after restart', async () => {
    host.packageRefresh.mockRejectedValue(new Error('lost response'));
    await ready();
    await automatic.tick();
    await reload();
    await automatic.tick();
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    expect((await automatic.readSystem()).lastAttempt?.state).toBe('interrupted');
    expect(host.packagePlan).not.toHaveBeenCalled();
  });
  it('resumes observation of an accepted refresh across process restart, without dispatching it again', async () => {
    await ready();
    await automatic.tick();
    await reload();
    await automatic.tick();
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    expect(host.packageApply).toHaveBeenCalledTimes(1);
  });
  it.each(['refresh', 'install'])('keeps only job observation alive when disabled during accepted %s', async (phase) => {
    await ready();
    await automatic.tick();
    if (phase === 'install') await automatic.tick();
    await automatic.updateSystem({ enabled: false });
    expect(vi.getTimerCount()).toBe(1);
    host.packageJob.mockResolvedValue({
      job: phase === 'install' ? { id: installId, state: 'complete', rebootRequired: true } : { id: refreshId, kind: 'refresh', state: 'complete' },
    });
    await automatic.tick();
    expect((await automatic.readSystem()).lastAttempt?.state).toBe('complete');
    expect(host.packageApply).toHaveBeenCalledTimes(phase === 'install' ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not adopt an installation response with a different job ID', async () => {
    await ready();
    await automatic.tick();
    host.packageApply.mockResolvedValue({ jobId: refreshId, state: 'queued' });
    await automatic.tick();
    expect((await automatic.readSystem()).lastAttempt?.state).toBe('interrupted');
    expect((await automatic.readSystem()).settings.enabled).toBe(false);
  });
  it('pauses an interrupted write-before-dispatch state instead of replaying it', async () => {
    await ready();
    await automatic.tick();
    const stored = JSON.parse(await fs.readFile(file(), 'utf8'));
    stored.attempt.state = 'applying';
    delete stored.attempt.jobId;
    await fs.writeFile(file(), JSON.stringify(stored), { mode: 0o600 });
    await reload();
    await automatic.tick();
    expect((await automatic.readSystem()).settings.enabled).toBe(false);
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    expect(host.packageApply).not.toHaveBeenCalled();
  });
  it.each(['disable', 'shared-time', 'downgrade'])('prevents apply when %s changes while a plan is being prepared', async (change) => {
    await ready();
    await automatic.tick();
    let resolve!: (v: unknown) => void;
    host.packagePlan.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const tick = automatic.tick();
    await vi.waitFor(() => expect(host.packagePlan).toHaveBeenCalledTimes(1));
    if (change === 'disable') await automatic.updateSystem({ enabled: false });
    if (change === 'shared-time') await automatic.update({ ...globalSettings, schedule: { time: '23:00', timezone: 'UTC' } });
    if (change === 'downgrade') await automatic.pauseForDowngrade();
    resolve({ planId: installId, selected: [candidate], operations: [{ ...candidate, action: 'upgrade' }] });
    await tick;
    expect(host.packageApply).not.toHaveBeenCalled();
  });
  it('a later disable invalidates an older enable request still checking the helper', async () => {
    let resolve!: (v: unknown) => void;
    host.status.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const enabling = automatic.updateSystem({ enabled: true, schedule: { time: '03:00' } });
    await vi.waitFor(() => expect(host.status).toHaveBeenCalledTimes(1));
    await automatic.updateSystem({ enabled: false });
    resolve(healthy);
    await expect(enabling).rejects.toThrow('settings changed');
    expect((await automatic.readSystem()).settings.enabled).toBe(false);
  });
  it('a downgrade pause invalidates an enable that started while system updates were still off', async () => {
    let resolve!: (v: unknown) => void;
    host.status.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const enabling = automatic.updateSystem({ enabled: true, schedule: { time: '03:00' } });
    await vi.waitFor(() => expect(host.status).toHaveBeenCalledTimes(1));
    await automatic.pauseForDowngrade();
    resolve(healthy);
    await expect(enabling).rejects.toThrow('settings changed');
    expect((await automatic.readSystem()).settings.enabled).toBe(false);
  });
  it('never installs after an empty refreshed inventory', async () => {
    await ready();
    await automatic.tick();
    host.packages.mockResolvedValue({ ...inventory, packageCount: 0, packages: [] });
    await automatic.tick();
    expect((await automatic.readSystem()).lastAttempt?.state).toBe('no-update');
    expect(host.packagePlan).not.toHaveBeenCalled();
  });
  it.each([
    { ...inventory, truncated: true },
    { ...inventory, packageCount: 1001, packages: Array.from({ length: 1001 }, (_, index) => ({ ...candidate, name: `p${index}` })) },
    { ...inventory, manager: 'packagekit', fullUpgradeOnly: true },
    { ...inventory, packageCount: 2, packages: [candidate, candidate] },
    { ...inventory, packages: [{ ...candidate, sources: [{ trusted: false }] }] },
  ])('requires manual review for unsafe or oversized inventory', async (value) => {
    await ready();
    await automatic.tick();
    host.packages.mockResolvedValue(value);
    await automatic.tick();
    expect(host.packageApply).not.toHaveBeenCalled();
    expect((await automatic.readSystem()).settings.enabled).toBe(false);
  });
  it('rejects changed candidates or more than 1000 simulated operations', async () => {
    await ready();
    await automatic.tick();
    host.packagePlan.mockResolvedValue({ planId: installId, selected: [candidate], operations: Array(1001).fill({ action: 'upgrade' }) });
    await automatic.tick();
    expect(host.packageApply).not.toHaveBeenCalled();
  });
  it('does not change the legacy core/app state format and isolates a corrupt system policy', async () => {
    await automatic.update(globalSettings);
    const original = await fs.readFile(file('settings.json'), 'utf8');
    await ready();
    expect(await fs.readFile(file('settings.json'), 'utf8')).toBe(original);
    expect((await fs.stat(file())).mode & 0o077).toBe(0);
    await fs.writeFile(file(), '{broken');
    await reload();
    expect((await automatic.readSystem()).available).toBe(false);
    expect((await automatic.read()).available).toBe(true);
  });
  it('does not run a valid system policy with an unreadable shared schedule', async () => {
    await ready();
    await fs.writeFile(file('settings.json'), '{broken', { mode: 0o600 });
    await reload();
    await automatic.tick();
    expect((await automatic.readSystem()).available).toBe(false);
    expect(host.packageRefresh).not.toHaveBeenCalled();
  });
  it('allows disabling with an older or missing helper but rejects enabling it', async () => {
    await ready();
    host.status.mockResolvedValue({ available: false });
    await automatic.updateSystem({ enabled: false });
    await expect(automatic.updateSystem({ enabled: true })).rejects.toThrow('host service');
    expect((await automatic.readSystem()).settings.enabled).toBe(false);
  });

  it('installs a long list of PackageKit updates in one go', async () => {
    const packages = Array.from({ length: 400 }, (_, index) => ({ ...candidate, name: `texlive-${index}:noarch` }));
    host.packages.mockResolvedValue({ ...inventory, manager: 'packagekit', fullUpgradeOnly: false, packageCount: 400, packages });
    host.packagePlan.mockResolvedValue({
      planId: installId,
      selected: packages,
      operations: packages.map((item) => ({ ...item, action: 'upgrade' })),
    });
    await ready();
    await automatic.tick();
    await automatic.tick();
    expect(host.packageApply).toHaveBeenCalledExactlyOnceWith(installId);
  });
  it.each([
    [{ automaticPackages: { available: false, reason: 'Arch Linux is always updated as a whole.' } }, 'updated as a whole'],
    [{ automaticPackages: { available: false, reason: 'Install PackageKit to update this system from Orbis.' } }, 'Install PackageKit'],
    [{ automaticPackages: undefined }, 'Update the Orbis host service'],
    [{ available: false, automaticPackages: undefined, reason: 'The Orbis host service is not running.' }, 'not running'],
  ])('says why a server has no schedule, refuses it and never starts one: %j', async (status, reason) => {
    await ready();
    host.status.mockResolvedValue({ ...healthy, ...status });
    expect((await automatic.readSystem()).unsupported).toContain(reason);
    await automatic.tick();
    expect(host.packageRefresh).not.toHaveBeenCalled();
    await expect(automatic.updateSystem({ enabled: true })).rejects.toThrow(BadRequestException);
    await automatic.updateSystem({ enabled: false });
    expect((await automatic.readSystem()).settings.enabled).toBe(false);
  });
  it.each(['list', 'plan', 'apply', 'refresh'])('keeps the schedule and gives the reason when the host refuses the %s', async (step) => {
    const refusal = new HttpException('This would remove moby-engine. Review it on the server.', 409);
    const calls = { list: host.packages, plan: host.packagePlan, apply: host.packageApply, refresh: host.packageRefresh };
    calls[step as keyof typeof calls].mockRejectedValue(refusal);
    await ready();
    for (let count = 0; count < 4; count++) await automatic.tick();
    expect(await automatic.readSystem()).toMatchObject({
      settings: { enabled: true },
      lastAttempt: { state: 'failed', message: `Nothing was installed. ${refusal.message} Orbis tries again tomorrow.` },
    });
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    expect(host.packageApply).toHaveBeenCalledTimes(step === 'apply' ? 1 : 0);
  });
  it('names the reason when the updates cannot be listed', async () => {
    await ready();
    await automatic.tick();
    host.packages.mockResolvedValue({ available: false, reason: 'The PackageKit service on this server does not answer.' });
    await automatic.tick();
    expect(await automatic.readSystem()).toMatchObject({
      settings: { enabled: true },
      lastAttempt: { state: 'failed', message: expect.stringContaining('PackageKit service on this server does not answer.') },
    });
  });
  it('stops after an installation that failed and names the reason', async () => {
    await ready();
    await automatic.tick();
    await automatic.tick();
    host.packageJob.mockResolvedValue({ job: { id: installId, state: 'failed', message: 'No space left on device' } });
    await automatic.tick();
    expect(await automatic.readSystem()).toMatchObject({
      settings: { enabled: false },
      pauseReason: expect.stringContaining('No space left on device.'),
    });
  });
  it('keeps the schedule when an installation ended before it changed anything, and ignores an older failure', async () => {
    host.packageJob.mockResolvedValue({ job: { id: installId, state: 'failed', message: 'Failed to acquire system repo lock' } });
    await ready();
    await automatic.tick();
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    host.packageJob.mockResolvedValue({ job: { id: refreshId, kind: 'refresh', state: 'complete' } });
    await automatic.tick();
    const message = 'This server is building drivers for a new kernel. It has not finished, so nothing was changed.';
    host.packageJob.mockResolvedValue({ job: { id: installId, state: 'failed', message, untouched: true } });
    await automatic.tick();
    expect(await automatic.readSystem()).toMatchObject({
      settings: { enabled: true },
      lastAttempt: { state: 'failed', message: expect.stringContaining(message) },
    });
  });
  it('waits while Orbis updates itself, installs afterwards, and gives up for the day after an hour', async () => {
    await ready();
    await automatic.tick();
    host.status.mockResolvedValue({ ...healthy, job: { state: 'running' } });
    await automatic.tick();
    expect(host.packagePlan).not.toHaveBeenCalled();
    host.status.mockResolvedValue(healthy);
    await automatic.tick();
    expect(host.packageApply).toHaveBeenCalledTimes(1);
    host.packageJob.mockResolvedValue({ job: { id: installId, state: 'complete' } });
    await automatic.tick();

    vi.setSystemTime(new Date('2026-10-26T03:05:00Z'));
    await automatic.tick();
    host.packageJob.mockResolvedValue({ job: { id: refreshId, kind: 'refresh', state: 'complete' } });
    apps.getApps.mockResolvedValue([{ appName: 'media', appStoreSlug: 'store', status: 'updating', version: 1 }]);
    await automatic.tick();
    vi.setSystemTime(new Date('2026-10-26T04:06:00Z'));
    await automatic.tick();
    expect(host.packageApply).toHaveBeenCalledTimes(1);
    expect(await automatic.readSystem()).toMatchObject({ settings: { enabled: true }, lastAttempt: { state: 'deferred' } });
  });

  it('requires an explicitly configured system time before any enablement host probe', async () => {
    await expect(automatic.updateSystem({ enabled: true })).rejects.toThrow('Choose and save a system update time');
    expect(host.status).not.toHaveBeenCalled();
    expect((await automatic.readSystem()).settings.schedule).toBeNull();
    await automatic.updateSystem({ enabled: false, schedule: { time: '05:00' } });
    expect((await automatic.readSystem()).settings).toMatchObject({ enabled: false, schedule: { time: '05:00' } });
    await automatic.updateSystem({ enabled: true });
    expect((await automatic.readSystem()).settings).toMatchObject({ enabled: true, schedule: { time: '05:00' } });
    const stored = JSON.parse(await fs.readFile(file(), 'utf8'));
    expect(stored.enabled).toBe(false);
  });
  it('pauses legacy enabled system policy without silently adopting the apps default time', async () => {
    const folder = path.dirname(file());
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      file(),
      JSON.stringify({
        version: 1,
        revision: 3,
        enabled: true,
        phase: null,
        settingsRevision: null,
        policyRevision: null,
        attempt: null,
        pauseReason: null,
      }),
      { mode: 0o600 },
    );
    await reload();
    await automatic.tick();
    expect(await automatic.readSystem()).toMatchObject({
      settings: { enabled: false, schedule: null },
      pauseReason: expect.stringContaining('Choose and save'),
    });
    expect(host.packageRefresh).not.toHaveBeenCalled();
    expect(JSON.parse(await fs.readFile(file(), 'utf8')).enabled).toBe(false);
  });
  it('rejects stale system revision and independent time edits stop refresh-to-install continuation', async () => {
    await ready();
    await automatic.tick();
    const read = await automatic.readSystem();
    await expect(automatic.updateSystem({ enabled: true, expectedRevision: read.revision - 1 })).rejects.toThrow('settings changed');
    await automatic.updateSystem({ enabled: true, schedule: { time: '07:00' }, expectedRevision: read.revision });
    await automatic.tick();
    expect(host.packageApply).not.toHaveBeenCalled();
  });
  it('a partial system consent write leaves legacy OFF and cannot resurrect enabled policy after restart', async () => {
    await ready();
    const rename = fs.rename;
    const failure = vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (String(target).endsWith('/schedule-policy.json')) throw new Error('Controlled system consent write failure');
      return rename(source, target);
    });
    await expect(automatic.updateSystem({ enabled: true, schedule: { time: '06:00' } })).rejects.toThrow('saved safely');
    failure.mockRestore();
    expect(JSON.parse(await fs.readFile(file(), 'utf8')).enabled).toBe(false);
    await reload();
    await automatic.tick();
    expect((await automatic.readSystem()).settings.enabled).toBe(false);
    expect(host.packageRefresh).not.toHaveBeenCalled();
  });

  it('actually admits Core03, apps04 and system05 independently and serializes simultaneous ticks', async () => {
    releases.latest.mockResolvedValue({
      tag: 'v0.1.0-beta.99',
      imageManifestUrl: 'https://github.com/twentylines/orbis/releases/download/v0.1.0-beta.99/release-manifest.json',
    });
    host.plan.mockResolvedValue({ planId: 'core-plan', currentTag: healthy.currentTag, targetTag: 'v0.1.0-beta.99', appsMustBeStopped: false });
    host.apply.mockResolvedValue({ jobId: 'core-job' });
    lifecycle.updateApp.mockResolvedValue({ requestId: 'app-job' });
    apps.getApps.mockResolvedValue([{ appName: 'media', appStoreSlug: 'store', status: 'running', version: 1 }]);
    await automatic.update({
      orbis: { enabled: true, mode: 'scheduled' },
      apps: { enabled: true },
      schedule: { time: '04:00' },
      orbisSchedule: { time: '03:00' },
    });
    await ready('05:00');
    await Promise.all(Array.from({ length: 8 }, () => automatic.tick()));
    expect(host.apply).toHaveBeenCalledTimes(1);
    expect(lifecycle.updateApp).not.toHaveBeenCalled();
    expect(host.packageRefresh).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-10-25T04:01:00Z'));
    await Promise.all(Array.from({ length: 8 }, () => automatic.tick()));
    expect(host.apply).toHaveBeenCalledTimes(1);
    expect(lifecycle.updateApp).toHaveBeenCalledExactlyOnceWith({ appUrn: 'media:store', performBackup: true });
    expect(host.packageRefresh).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-10-25T05:01:00Z'));
    await Promise.all(Array.from({ length: 8 }, () => automatic.tick()));
    expect(host.packageRefresh).toHaveBeenCalledTimes(1);
    expect(host.apply).toHaveBeenCalledTimes(1);
    expect(lifecycle.updateApp).toHaveBeenCalledTimes(1);
    await automatic.tick();
    expect(host.packageApply).toHaveBeenCalledTimes(1);
  });
});
