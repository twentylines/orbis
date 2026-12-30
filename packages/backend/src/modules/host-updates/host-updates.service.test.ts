import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { BadRequestException, HttpException } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { DriveHealthService } from '../system/drive-health.service';
import type { OrbisReleaseChannelsService } from '../system/orbis-release-channels.service';
import { HostUpdatesService } from './host-updates.service';

describe('host update Unix socket transport', () => {
  it('only returns a Tailscale login link while sign-in is pending', async () => {
    const candidate = new HostUpdatesService({} as never, mock<DriveHealthService>());
    const call = vi.spyOn(candidate as unknown as { call: (endpoint: string, body?: object) => Promise<unknown> }, 'call');
    const url = 'https://login.tailscale.com/a/test';
    call.mockResolvedValueOnce({ phase: 'sign-in', url }).mockResolvedValueOnce({ phase: 'ready', url });
    expect(await candidate.tailscaleSetup(true)).toEqual({ phase: 'sign-in', url });
    expect(call).toHaveBeenCalledWith('/v1/tailscale/setup', {});
    expect(await candidate.tailscaleSetup(false)).toEqual({ phase: 'ready' });
    for (const bad of ['https://elsewhere.test/a/test', `${url}?redirect=1`, `${url}/more`, undefined]) {
      call.mockResolvedValueOnce({ phase: 'sign-in', url: bad });
      await expect(candidate.tailscaleSetup(false)).rejects.toThrow();
    }
  });

  it('shows remote sign-in only where the host offers it', async () => {
    const candidate = new HostUpdatesService({} as never, mock<DriveHealthService>());
    const call = vi.spyOn(candidate as unknown as { call: (endpoint: string, body?: object) => Promise<unknown> }, 'call');
    call.mockRejectedValueOnce(new HttpException('This server cannot do that.', 404)).mockResolvedValueOnce({ available: false });
    expect([await candidate.ssh(), await candidate.ssh()]).toEqual([{ available: false }, { available: false }]);
    call.mockResolvedValueOnce({ available: true, enabled: true, user: 'sam', address: null });
    expect(await candidate.changeSsh(true)).toEqual({ available: true, enabled: true, user: 'sam', address: null });
    expect(call).toHaveBeenLastCalledWith('/v1/ssh', { enabled: true });
    call.mockRejectedValueOnce(new HttpException('SSH did not change.', 409));
    await expect(candidate.changeSsh(false)).rejects.toThrow('SSH did not change.');
  });

  it('rejects SMART installation on old helpers before dispatching an install or review', async () => {
    const candidate = new HostUpdatesService({} as never, mock<DriveHealthService>());
    const status = vi.spyOn(candidate, 'status').mockResolvedValue({ available: true, capabilities: [] });
    const call = vi.spyOn(candidate as unknown as { call: (endpoint: string, body?: object) => Promise<unknown> }, 'call');
    await expect(candidate.smartToolsPlan()).rejects.toThrow('Update the Orbis host service');
    await expect(candidate.smartToolsApply('00000000-0000-4000-8000-000000000000')).rejects.toThrow('Update the Orbis host service');
    status.mockResolvedValue({ available: true, capabilities: ['packages.external.v1'] });
    await expect(candidate.smartToolsPlan()).rejects.toThrow('host package manager');
    expect(call).not.toHaveBeenCalled();
    status.mockRestore();
    call.mockRestore();
  });

  it('allows only complete fixed-package SMART reviews and exact plan applies', async () => {
    const candidate = new HostUpdatesService({} as never, mock<DriveHealthService>());
    vi.spyOn(candidate, 'status').mockResolvedValue({ available: true, capabilities: ['drives.tools-install.v1'] });
    const plan = {
      planId: '00000000-0000-4000-8000-000000000000',
      createdAt: 1000,
      expiresAt: 1900,
      selected: [{ name: 'smartmontools', installedVersion: null, candidateVersion: '7.4-2build1' }],
      operations: [{ name: 'smartmontools', installedVersion: null, candidateVersion: '7.4-2build1', action: 'install' }],
    };
    const call = vi.spyOn(candidate as unknown as { call: (endpoint: string, body?: object) => Promise<unknown> }, 'call').mockResolvedValue(plan);
    expect(await candidate.smartToolsPlan()).toEqual(plan);
    expect(call).toHaveBeenLastCalledWith('/v1/drives/tools/plan', {});
    for (const changed of [
      { selected: [{ ...plan.selected[0], name: 'curl' }] },
      { selected: [{ ...plan.selected[0], candidateVersion: '7.4; reboot' }] },
      { operations: [{ ...plan.operations[0], action: 'upgrade' }] },
      { operations: [] },
      { selected: [null] },
      { expiresAt: 1901 },
    ]) {
      call.mockResolvedValueOnce({ ...plan, ...changed });
      await expect(candidate.smartToolsPlan()).rejects.toThrow('invalid SMART tools review');
    }
    call.mockResolvedValueOnce({ jobId: plan.planId, state: 'queued' });
    await candidate.smartToolsApply(plan.planId);
    expect(call).toHaveBeenLastCalledWith('/v1/drives/tools/apply', { planId: plan.planId });
    for (const id of ['../invalid', 'id; reboot', 5]) await expect(candidate.smartToolsApply(id)).rejects.toThrow('Review the SMART tools');
  });

  let directory: string;
  let server: http.Server;
  let service: HostUpdatesService;
  const originalSocket = process.env.ORBIS_HOST_SOCKET;
  const originalVersion = process.env.ORBIS_VERSION;
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let selectedChannel: { version: 1; channel: 'stable' | 'nightly'; revision: string } = { version: 1, channel: 'nightly', revision: 'initial' };
  const channels = {
    read: vi.fn(async () => selectedChannel),
    status: vi.fn(),
  };
  let backupResponse = 202;
  let restartSupported = true;
  let updateJob: Record<string, unknown> | null = null;
  let packageReview: Record<string, unknown> = {
    planId: '00000000-0000-4000-8000-000000000000',
    createdAt: 1_700_000_000,
    selected: [{ name: 'base-files:arm64' }],
    operations: [],
  };
  let driveResponse: 'accepted' | 'declined' | 'failed' = 'accepted';
  const drives = mock<DriveHealthService>();

  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'orbis-host-transport-'));
    const socketPath = path.join(directory, 'host.sock');
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
        requests.push({ method: request.method || '', path: request.url || '', body });
        response.setHeader('Content-Type', 'application/json');
        if (request.url === '/v1/update-backup/apply') {
          response.statusCode = backupResponse;
          response.end(
            JSON.stringify(
              backupResponse === 202
                ? { jobId: body.planId, state: 'running', phase: 'backing-up', backupId: 'moment' }
                : { error: 'The Memory Lane disk is full.' },
            ),
          );
          return;
        }
        if (request.url === '/v1/update-backup/cancel') {
          response.statusCode = 202;
          response.end(JSON.stringify({ jobId: body.jobId, state: 'cancelled' }));
          return;
        }
        if (request.url === '/v1/drives/test') {
          response.statusCode = driveResponse === 'failed' ? 503 : 202;
          response.end(JSON.stringify({ accepted: driveResponse === 'accepted', message: 'Self-test request result.' }));
          return;
        }
        if (request.url?.startsWith('/v1/restart')) {
          response.statusCode = restartSupported ? 200 : 404;
          response.end(
            JSON.stringify(
              restartSupported
                ? request.url === '/v1/restart'
                  ? { available: true, job: null }
                  : request.url === '/v1/restart/plan'
                    ? { planId: '00000000-0000-4000-8000-000000000000', expiresAt: 123, rebootRequired: true }
                    : { jobId: '00000000-0000-4000-8000-000000000000', state: 'restarting' }
                : { error: 'not found' },
            ),
          );
          return;
        }
        response.end(
          JSON.stringify(
            request.url === '/v1/status'
              ? { available: true, enrolled: true, capabilities: ['release-channels.v1'], job: updateJob }
              : request.url === '/v1/packages'
                ? { available: true, packageCount: 1, packages: [] }
                : request.url === '/v1/packages/job'
                  ? { available: true, job: null }
                  : request.url === '/v1/packages/plan'
                    ? packageReview
                    : ['/v1/apply', '/v1/packages/apply', '/v1/packages/refresh'].includes(request.url ?? '')
                      ? { jobId: '00000000-0000-4000-8000-000000000000', state: 'queued' }
                      : request.url?.startsWith('/v1/packages/changelog?')
                        ? { name: 'base-files:arm64', available: true, body: 'Ubuntu changelog' }
                        : { planId: '00000000-0000-4000-8000-000000000000' },
          ),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    process.env.ORBIS_HOST_SOCKET = socketPath;
    process.env.ORBIS_VERSION = 'v0.1.0-beta.7';
    service = new HostUpdatesService(channels as never, drives);
  });

  afterAll(async () => {
    process.env.ORBIS_HOST_SOCKET = originalSocket;
    if (originalVersion === undefined) delete process.env.ORBIS_VERSION;
    else process.env.ORBIS_VERSION = originalVersion;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  it('sends fixed status and plan requests through the local socket', async () => {
    expect(await service.status()).toMatchObject({ available: true, enrolled: true });
    expect(await service.plan('v0.1.0-beta.8')).toMatchObject({ planId: '00000000-0000-4000-8000-000000000000' });
    expect(requests).toContainEqual({ method: 'GET', path: '/v1/status', body: null });
    expect(requests).toContainEqual({ method: 'POST', path: '/v1/plan', body: { tag: 'v0.1.0-beta.8' } });
    const planId = '00000000-0000-4000-8000-000000000000';
    await service.download(planId);
    await service.download(planId);
    expect(requests.filter(({ path }) => path === '/v1/download')).toEqual(Array(2).fill({ method: 'POST', path: '/v1/download', body: { planId } }));
    await expect(service.download('00000000-0000-4000-8000-000000000099')).rejects.toThrow('new update or downgrade review');
  });

  it('passes optional byte progress through the existing status endpoint and tolerates old helpers', async () => {
    const download = {
      schema: 'orbis.download-progress.v1',
      phase: 'downloading',
      currentBytes: 42,
      totalBytes: null,
      totalKnown: false,
      alreadyCached: false,
      layersComplete: 1,
      layersTotal: 3,
      updatedAt: 1_700_000_000,
    };
    try {
      updateJob = { id: '00000000-0000-4000-8000-000000000000', state: 'running', targetTag: 'v0.1.0-beta.8', startedAt: 1, download };
      expect((await service.status()).job?.download).toEqual(download);
      delete updateJob.download;
      expect((await service.status()).job?.download).toBeUndefined();
    } finally {
      updateJob = null;
    }
  });

  it('prevents generic apply from bypassing downgrade revalidation, including after a core restart', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    const installed = process.env.ORBIS_VERSION;
    process.env.ORBIS_VERSION = 'v1.0.0-beta.92';
    try {
      await service.plan('v1.0.0-beta.90', true);
    } finally {
      process.env.ORBIS_VERSION = installed;
    }
    const count = requests.length;
    await expect(service.apply(id)).rejects.toThrow('new update or downgrade review');
    await expect(new HostUpdatesService(channels as never, drives).apply(id)).rejects.toThrow('new update or downgrade review');
    expect(requests).toHaveLength(count);
    await service.apply(id, true);
    expect(requests.at(-1)).toEqual({ method: 'POST', path: '/v1/apply', body: { planId: id } });
    await expect(service.apply(id, true)).rejects.toThrow('new update or downgrade review');
  });

  const withBackups = () => new HostUpdatesService(channels as never, drives, { get: () => ({ backupBeforeOrbisUpdate: true }) } as never);
  it('delegates the whole operation to the host and can follow and cancel it from a fresh dashboard', async () => {
    const dashboard = withBackups();
    const { planId } = await dashboard.plan('v0.1.0-beta.8');
    const accepted = await dashboard.apply(planId);
    expect(accepted).toEqual({ jobId: planId, state: 'running', phase: 'backing-up', backupId: 'moment' });
    expect(requests).toContainEqual({ method: 'POST', path: '/v1/update-backup/apply', body: { planId } });
    updateJob = { ...accepted, id: planId, backupPercent: 43 };
    const restarted = withBackups();
    expect((await restarted.status()).job).toMatchObject({ phase: 'backing-up', backupPercent: 43 });
    await expect(dashboard.apply(planId, false, false, true)).rejects.toThrow('already requested');
    await expect(restarted.cancel(planId)).resolves.toEqual({ jobId: planId, state: 'cancelled' });
    expect(requests.at(-1)).toMatchObject({ path: '/v1/update-backup/cancel', body: { jobId: planId } });
    updateJob = null;
  });
  it.each([422, 404])('fails closed on a refused backup (%i) and permits only an explicit bypass', async (status) => {
    const dashboard = withBackups();
    const { planId } = await dashboard.plan('v0.1.0-beta.8');
    backupResponse = status;
    try {
      await expect(dashboard.apply(planId)).rejects.toMatchObject({
        response: {
          statusCode: 422,
          message: status === 422 ? 'The Memory Lane disk is full.' : expect.stringContaining('cannot back up'),
        },
      });
      expect(requests.at(-1)?.path).toBe('/v1/update-backup/apply');
      await dashboard.apply(planId, false, false, true);
      expect(requests.at(-1)).toMatchObject({ path: '/v1/apply', body: { planId } });
    } finally {
      backupResponse = 202;
    }
  });
  it('allows the same review to proceed after its own backup fails later', async () => {
    const dashboard = withBackups();
    const { planId } = await dashboard.plan('v0.1.0-beta.8');
    const { backupId } = await dashboard.apply(planId);
    updateJob = { id: planId, backupId, state: 'failed', phase: 'backup-failed' };
    await dashboard.apply(planId, false, false, true);
    expect(requests.at(-1)).toMatchObject({ path: '/v1/apply', body: { planId } });
    updateJob = null;
  });

  it('keeps a single Apply request open while Host verifies its maintenance responder', async () => {
    const plan = await service.plan('v0.1.0-beta.8');
    const transport = vi.spyOn(http, 'request');
    const deadline = vi.spyOn(AbortSignal, 'timeout');
    try {
      await service.apply(plan.planId);
      await expect(service.apply(plan.planId)).rejects.toThrow('new update or downgrade review');
      const applyCalls = transport.mock.calls.filter(([options]) => typeof options === 'object' && 'path' in options && options.path === '/v1/apply');
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.[0]).toEqual(expect.objectContaining({ method: 'POST', signal: expect.any(AbortSignal) }));
      expect(deadline).toHaveBeenNthCalledWith(1, 120_000);
    } finally {
      transport.mockRestore();
      deadline.mockRestore();
    }
  });

  it('retains a no-backup plan only when its live-app and zero-snapshot claims agree', async () => {
    const candidate = new HostUpdatesService(channels as never, drives);
    vi.spyOn(candidate, 'status').mockResolvedValue({ available: true, capabilities: ['release-channels.v1'] });
    const plan = { planId: '00000000-0000-4000-8000-000000000001', backupPolicy: 'none', snapshotBytes: 0, appsMustBeStopped: false };
    const call = vi.spyOn(candidate as unknown as { call: (endpoint: string, body?: object) => Promise<unknown> }, 'call');
    for (const changed of [{ backupPolicy: 'other' }, { backupPolicy: null }, { snapshotBytes: 1 }, { appsMustBeStopped: true }]) {
      call.mockResolvedValueOnce({ ...plan, ...changed });
      await expect(candidate.plan('v0.1.0-beta.8')).rejects.toThrow('invalid update plan');
      await expect(candidate.apply(plan.planId)).rejects.toThrow('new update or downgrade review');
    }
    call.mockResolvedValueOnce(plan);
    expect(await candidate.plan('v0.1.0-beta.8')).toEqual(plan);
    call.mockRestore();
  });

  it('rejects ordinary downgrade plans and unverifiable installed versions before contacting the host', async () => {
    const planCount = requests.filter((request) => request.path === '/v1/plan').length;
    try {
      for (const version of ['', 'development', 'not-a-version']) {
        process.env.ORBIS_VERSION = version;
        await expect(service.plan('v0.1.0-beta.8')).rejects.toThrow('could not be verified');
      }
      process.env.ORBIS_VERSION = 'v0.1.0-beta.7';
      for (const target of ['v0.1.0-beta.7', 'v0.1.0-beta.6']) await expect(service.plan(target)).rejects.toThrow('downgrade review');
      expect(requests.filter((request) => request.path === '/v1/plan')).toHaveLength(planCount);
    } finally {
      process.env.ORBIS_VERSION = 'v0.1.0-beta.7';
    }
  });

  it('rejects untrusted tags before contacting the host service', async () => {
    const count = requests.length;
    await expect(service.plan('v0.1.0-beta.8; rm -rf /')).rejects.toThrow(BadRequestException);
    expect(requests).toHaveLength(count);
  });

  it('refreshes drive readings after accepted start and stop requests', async () => {
    const before = drives.invalidate.mock.calls.length;
    for (const kind of ['short', 'extended', 'abort']) {
      expect(await service.driveTest(`drive:${'a'.repeat(24)}`, kind)).toMatchObject({ accepted: true });
      expect(requests.at(-1)).toEqual({ method: 'POST', path: '/v1/drives/test', body: { id: `drive:${'a'.repeat(24)}`, kind } });
    }
    expect(drives.invalidate).toHaveBeenCalledTimes(before + 3);
  });

  it('preserves cached readings when a self-test is rejected or fails', async () => {
    const before = drives.invalidate.mock.calls.length;
    try {
      driveResponse = 'declined';
      expect(await service.driveTest(`drive:${'a'.repeat(24)}`, 'short')).toMatchObject({ accepted: false });
      driveResponse = 'failed';
      await expect(service.driveTest(`drive:${'a'.repeat(24)}`, 'short')).rejects.toThrow();
      const count = requests.length;
      expect(() => service.driveTest('/dev/sda', 'short')).toThrow(BadRequestException);
      expect(requests).toHaveLength(count);
      expect(drives.invalidate).toHaveBeenCalledTimes(before);
    } finally {
      driveResponse = 'accepted';
    }
  });

  it('rejects tags outside the published channel grammar before contacting the host service', async () => {
    const count = requests.length;
    for (const tag of ['v0.1.0-nightly.20261025', 'v0.1.0-dev.1', 'v0.1.0-alpha.1']) {
      await expect(service.plan(tag)).rejects.toThrow(BadRequestException);
      await expect(service.plan(tag, true)).rejects.toThrow(BadRequestException);
    }
    expect(requests).toHaveLength(count);
  });

  it('rejects a beta target on Stable and invalidates a reviewed apply after the channel revision changes', async () => {
    const count = requests.length;
    selectedChannel = { version: 1, channel: 'stable', revision: 'stable-revision' };
    await expect(service.plan('v1.0.1-beta.2')).rejects.toThrow('selected update channel');
    expect(requests).toHaveLength(count);

    selectedChannel = { version: 1, channel: 'nightly', revision: 'nightly-before' };
    await service.plan('v1.0.1-beta.2');
    selectedChannel = { version: 1, channel: 'nightly', revision: 'nightly-after' };
    await expect(service.apply('00000000-0000-4000-8000-000000000000')).rejects.toThrow('new update or downgrade review');
    expect(requests.at(-1)).toEqual({ method: 'POST', path: '/v1/plan', body: { tag: 'v1.0.1-beta.2' } });
  });

  it('reads packages and a fixed candidate changelog through the socket', async () => {
    expect(await service.packages()).toMatchObject({ available: true, packageCount: 1 });
    expect(await service.packageChangelog('base-files:arm64')).toMatchObject({ available: true, name: 'base-files:arm64' });
    expect(requests).toContainEqual({ method: 'GET', path: '/v1/packages', body: null });
    expect(requests).toContainEqual({ method: 'GET', path: '/v1/packages/changelog?name=base-files%3Aarm64', body: null });
  });

  it('rejects package names with query syntax before contacting the socket', async () => {
    const count = requests.length;
    expect(() => service.packageChangelog('base-files&name=other')).toThrow(BadRequestException);
    expect(requests).toHaveLength(count);
  });

  it('sends reviewed package plan and apply requests with fixed fields', async () => {
    expect(await service.packageJob()).toMatchObject({ available: true, job: null });
    expect(await service.packagePlan(['base-files:arm64'])).toHaveProperty('planId');
    expect(await service.packageApply('00000000-0000-4000-8000-000000000000')).toMatchObject({ state: 'queued' });
    expect(requests).toContainEqual({ method: 'POST', path: '/v1/packages/plan', body: { names: ['base-files:arm64'] } });
    expect(requests).toContainEqual({
      method: 'POST',
      path: '/v1/packages/apply',
      body: { planId: '00000000-0000-4000-8000-000000000000' },
    });
  });

  it('reviews the full set from the host without sending names, including reviews over one MiB', async () => {
    const previous = packageReview;
    const selected = Array.from({ length: 1100 }, (_, index) => ({ name: `pkg-${index}`, ready: true, sources: [{ origin: 'a'.repeat(980) }] }));
    try {
      packageReview = { ...previous, selected, operations: selected.map(({ name }) => ({ name, action: 'upgrade', candidateVersion: '2' })) };
      expect((await service.packagePlan('all')).selected).toHaveLength(1100);
      expect(requests.at(-1)).toEqual({ method: 'POST', path: '/v1/packages/plan', body: { fullUpgrade: true } });
      for (const rows of [[], [selected[0], selected[0]], [{ name: 'held', ready: false }]]) {
        packageReview = { ...previous, selected: rows };
        await expect(service.packagePlan('all')).rejects.toThrow('invalid package review');
      }
    } finally {
      packageReview = previous;
    }
  });

  it('adds the existing expiry contract for older package helpers', async () => {
    const plan = await service.packagePlan(['base-files:arm64']);
    expect(plan.createdAt).toBe(1_700_000_000);
    expect(plan.expiresAt).toBe(1_700_000_900);
  });

  it('preserves an explicit earlier package-review deadline in Unix seconds', async () => {
    const previous = packageReview;
    try {
      packageReview = { ...previous, expiresAt: 1_700_000_120 };
      expect((await service.packagePlan(['base-files:arm64'])).expiresAt).toBe(1_700_000_120);
    } finally {
      packageReview = previous;
    }
  });

  it('rejects invalid package reviews or a different selection before any apply request', async () => {
    const previous = packageReview;
    const count = requests.length;
    try {
      for (const change of [
        { createdAt: '1700000000' },
        { expiresAt: null },
        { expiresAt: 1_700_000_000 },
        { expiresAt: 1_700_001_000 },
        { selected: [{ name: 'other-package:arm64' }] },
        { operations: null },
      ]) {
        packageReview = { ...previous, ...change };
        await expect(service.packagePlan(['base-files:arm64'])).rejects.toThrow('invalid package review');
      }
      expect(requests.slice(count).every((item) => item.path === '/v1/packages/plan')).toBe(true);
    } finally {
      packageReview = previous;
    }
  });

  it('refreshes through the fixed host endpoint with no command or package options', async () => {
    expect(await service.packageRefresh()).toMatchObject({ jobId: '00000000-0000-4000-8000-000000000000', state: 'queued' });
    expect(requests.at(-1)).toEqual({ method: 'POST', path: '/v1/packages/refresh', body: {} });
  });

  it('rejects malformed package plans before sending them to the host', () => {
    const count = requests.length;
    expect(() => service.packagePlan(['base-files:arm64', 'base-files:arm64'])).toThrow(BadRequestException);
    expect(() => service.packagePlan(['--option'])).toThrow(BadRequestException);
    expect(() => service.packageApply('anything')).toThrow(BadRequestException);
    expect(requests).toHaveLength(count);
  });

  it('sends only the reviewed restart ID and fixed restart paths to the host', async () => {
    const planId = '00000000-0000-4000-8000-000000000000';
    expect(await service.restartStatus()).toEqual({ available: true, job: null });
    expect(await service.restartPlan()).toEqual({ planId, expiresAt: 123, rebootRequired: true });
    expect(await service.restartApply(planId)).toEqual({ jobId: planId, state: 'restarting' });
    expect(requests).toContainEqual({ method: 'GET', path: '/v1/restart', body: null });
    expect(requests).toContainEqual({ method: 'POST', path: '/v1/restart/plan', body: {} });
    expect(requests).toContainEqual({ method: 'POST', path: '/v1/restart/apply', body: { planId } });
    const count = requests.length;
    expect(() => service.restartApply('restart; shell')).toThrow(BadRequestException);
    expect(requests).toHaveLength(count);
  });

  it('explains old helper capability instead of presenting an unusable restart', async () => {
    restartSupported = false;
    try {
      expect(await service.restartStatus()).toEqual({
        available: false,
        reason: 'Update the Orbis host service to enable server restarts.',
        job: null,
      });
      await expect(service.restartPlan()).rejects.toThrow('Update the Orbis host service to enable server restarts.');
      await expect(service.restartApply('00000000-0000-4000-8000-000000000000')).rejects.toThrow(
        'Update the Orbis host service to enable server restarts.',
      );
    } finally {
      restartSupported = true;
    }
  });
});

describe('a host service that does not answer properly', () => {
  const original = process.env.ORBIS_HOST_SOCKET;
  let directory: string;
  let server: http.Server;
  let answer: http.RequestListener;
  let service: HostUpdatesService;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'orbis-host-failure-'));
    process.env.ORBIS_HOST_SOCKET = path.join(directory, 'host.sock');
    server = http.createServer((request, response) => answer(request, response));
    await new Promise<void>((resolve) => server.listen(process.env.ORBIS_HOST_SOCKET, resolve));
    service = new HostUpdatesService(mock<OrbisReleaseChannelsService>(), mock<DriveHealthService>());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env.ORBIS_HOST_SOCKET = original;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  const retry = 'Check its current state before trying again.';

  it('ends a request at its deadline although data still arrives', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(150));
    const timers: NodeJS.Timeout[] = [];
    answer = (_request, response) => void timers.push(setInterval(() => response.write(' '), 20));
    expect(await service.status()).toEqual({ available: false, reason: 'The Orbis host service did not answer in time.' });
    await expect(service.packageSetup()).rejects.toThrow(retry);
    expect(deadline.mock.calls).toEqual([[10_000], [60_000]]);
    for (const timer of timers) clearInterval(timer);
  });

  it.each([
    [
      'ended the connection before it had answered',
      (response: http.ServerResponse) => void response.write('{"available":', () => response.destroy()),
    ],
    ['sent an answer that Orbis cannot read', (response: http.ServerResponse) => void response.end('<html>')],
    ['sent more than Orbis accepts', (response: http.ServerResponse) => void response.end(' '.repeat(70 * 1024))],
  ])('says that it %s, and that a change may have happened', async (problem, respond) => {
    answer = (_request, response) => respond(response);
    expect(await service.status()).toEqual({ available: false, reason: `The Orbis host service ${problem}.` });
    await expect(service.packageSetup()).rejects.toThrow(`${problem}. The request may still have been carried out. ${retry}`);
    await expect(service.restartPlan()).rejects.toThrow(new RegExp(`${problem}\\.$`));
  });

  it('reads a package job with two full logs', async () => {
    const output = { text: '"\n'.repeat(24 * 1024), bytes: 1 << 20, truncated: true, updatedAt: 1 };
    const job = { id: '00000000-0000-4000-8000-000000000000', kind: 'refresh', state: 'complete', output, lastUpdate: { output } };
    answer = (_request, response) => void response.end(JSON.stringify({ available: true, job }));
    expect(await service.packageJob()).toEqual({ available: true, job });
  });

  it.each(['null', '[]', '{}', '{"jobId":5}'])('does not take %s for the start of a job', async (body) => {
    answer = (_request, response) => void response.end(body);
    const id = '00000000-0000-4000-8000-000000000000';
    for (const change of [() => service.recover(id), () => service.packageSetup(), () => service.packageRefresh(), () => service.restartApply(id)])
      await expect(change()).rejects.toThrow(`sent an answer that Orbis cannot read. The request may still have been carried out. ${retry}`);
    if (!body.startsWith('{')) expect(await service.status()).toMatchObject({ available: false });
  });

  it('says that it is not running when nothing can have happened', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await service.status()).toEqual({ available: false, reason: 'The Orbis host service is not running.' });
    await expect(service.packageSetup()).rejects.toThrow(/not running\.$/);
    server.listen(path.join(directory, 'other.sock'));
  });
});
