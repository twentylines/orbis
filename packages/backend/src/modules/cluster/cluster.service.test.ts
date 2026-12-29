import { fromAny } from '@total-typescript/shoehorn';
import { expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { createMockApp, createMockAppInfo } from '@/tests/helpers/app-mocks';
import { ClusterService } from './cluster.service';

type Dependencies = ConstructorParameters<typeof ClusterService>;

const authority = { pairing: 'pairing', from: 'admin' };

const peerFixture = () => {
  const state = mock<Dependencies[0]>();
  const releases = mock<Dependencies[3]>();
  const channels = mock<Dependencies[19]>();
  const activity = mock<Dependencies[14]>();
  const drives = mock<Dependencies[15]>();
  const updates = mock<Dependencies[10]>();
  const lifecycle = mock<Dependencies[1]>();
  const appCommands = mock<Dependencies[16]>();
  const appTasks = mock<Dependencies[17]>();
  const marketplace = mock<Dependencies[12]>();
  const sentinel = mock<NonNullable<Dependencies[21]>>();
  const service = new ClusterService(
    state,
    lifecycle,
    mock<Dependencies[2]>(),
    releases,
    mock<Dependencies[4]>(),
    mock<Dependencies[5]>(),
    mock<Dependencies[6]>(),
    mock<Dependencies[7]>(),
    mock<Dependencies[8]>(),
    mock<Dependencies[9]>(),
    updates,
    mock<Dependencies[11]>(),
    marketplace,
    mock<Dependencies[13]>(),
    activity,
    drives,
    appCommands,
    appTasks,
    mock<Dependencies[18]>(),
    channels,
    undefined,
    sentinel,
  );
  return { state, releases, channels, activity, drives, updates, lifecycle, appCommands, appTasks, marketplace, sentinel, service };
};

it.each(['stable', 'nightly'] as const)('checks the paired server’s own %s channel for Orbis updates', async (channel) => {
  const { state, service, channels, releases } = peerFixture();
  state.authorize.mockResolvedValue(authority);
  channels.read.mockResolvedValue({ version: 1, channel, revision: 'current' });
  await service.peer({}, { action: 'read', resource: 'release' });
  expect(releases.latest).toHaveBeenCalledExactlyOnceWith(channel);
});

it('reads the app stores and Sentinel of a paired server only for a server that is trusted', async () => {
  const { state, marketplace, sentinel, service } = peerFixture();
  state.authorize.mockRejectedValue(new Error('Invalid signature'));
  await expect(service.peer({}, { action: 'command', command: 'refresh-apps', payload: {} })).rejects.toThrow('Invalid signature');
  await expect(service.peer({}, { action: 'read', resource: 'sentinel' })).rejects.toThrow('Invalid signature');
  expect(marketplace.initialize).not.toHaveBeenCalled();
  state.authorize.mockResolvedValue(authority);
  expect(await service.peer({}, { action: 'command', command: 'refresh-apps', payload: {} })).toEqual({ refreshed: true });
  expect(marketplace.initialize).toHaveBeenCalledOnce();
  const status = { available: true, installedVersion: '1.0.0', availableVersion: null, state: 'healthy' as const };
  sentinel.read.mockResolvedValue(status);
  expect(await service.peer({}, { action: 'read', resource: 'sentinel' })).toEqual(status);
});

it('queues only apps admitted by the shared bulk update selection and retains backups', async () => {
  const { state, lifecycle, service } = peerFixture();
  state.authorize.mockResolvedValue(authority);
  const info = createMockAppInfo({ id: 'ready' });
  lifecycle.getAppsWithAvailableUpdates.mockResolvedValue([
    { app: createMockApp({ status: 'stopped' }), info, metadata: { latestVersion: 2, latestDockerVersion: '2', localSubdomain: 'ready' } },
  ]);
  await expect(service.peer({}, { action: 'command', command: 'update-apps', payload: {} })).resolves.toEqual({
    queued: 1,
    failed: 0,
    results: [{ urn: info.urn, accepted: true }],
  });
  expect(lifecycle.updateApp).toHaveBeenCalledExactlyOnceWith({ appUrn: info.urn, performBackup: true, pairing: 'pairing' });
});

it('renews remote sampling only after peer authentication and valid monitoring parameters', async () => {
  const { state, activity, service } = peerFixture();
  state.authorize.mockRejectedValueOnce(new Error('Invalid signature'));
  await expect(service.peer({}, { action: 'read', resource: 'telemetry' })).rejects.toThrow('Invalid signature');
  expect(activity.touchPeer).not.toHaveBeenCalled();
  state.authorize.mockResolvedValue(authority);
  for (const body of [
    { action: 'read', resource: 'unknown' },
    { action: 'read', resource: 'history', params: { range: 'forever' } },
    { action: 'read', resource: 'host-history', params: { device: 'disk:../../etc/shadow' } },
    { action: 'read', resource: 'telemetry', params: [] },
  ]) {
    await expect(service.peer({}, body)).rejects.toThrow();
  }
  expect(activity.touchPeer).not.toHaveBeenCalled();
  await service.peer({}, { action: 'read', resource: 'telemetry' });
  expect(activity.touchPeer).toHaveBeenCalledOnce();
  await service.peer({}, { action: 'read', resource: 'host-history', params: { range: '5m', device: 'network:eth0' } });
  expect(activity.touchPeer).toHaveBeenCalledTimes(2);
});

it('does not keep collectors alive for release checks or local reads with their own browser stream', async () => {
  const { state, activity, service } = peerFixture();
  state.read.mockResolvedValue(fromAny({ id: 'local-server' }));
  state.authorize.mockResolvedValue(authority);
  await service.read('local-server', 'telemetry');
  await service.peer({}, { action: 'read', resource: 'build' });
  expect(activity.touchPeer).not.toHaveBeenCalled();
});

it('reads drive health through authenticated peers without starting unrelated telemetry collectors', async () => {
  const { state, activity, drives, service } = peerFixture();
  state.authorize.mockRejectedValueOnce(new Error('Invalid signature'));
  await expect(service.peer({}, { action: 'read', resource: 'drives' })).rejects.toThrow('Invalid signature');
  expect(drives.read).not.toHaveBeenCalled();
  state.authorize.mockResolvedValue(authority);
  const sample = { available: false as const, reason: 'Drive is sleeping.' };
  drives.read.mockResolvedValue(sample);
  expect(await service.peer({}, { action: 'read', resource: 'drives' })).toEqual(sample);
  expect(drives.read).toHaveBeenCalledOnce();
  expect(activity.touchPeer).not.toHaveBeenCalled();
});

it('dispatches a signed drive self-test and rejects additional or missing parameters', async () => {
  const { state, updates, service } = peerFixture();
  const payload = { id: `drive:${'a'.repeat(24)}`, kind: 'short' };
  state.authorize.mockRejectedValueOnce(new Error('Invalid signature'));
  await expect(service.peer({}, { action: 'command', command: 'drive-self-test', payload })).rejects.toThrow('Invalid signature');
  expect(updates.driveTest).not.toHaveBeenCalled();
  state.authorize.mockResolvedValue(authority);
  for (const invalid of [{}, { id: payload.id }, { ...payload, force: true }, { ...payload, path: '/dev/sda' }]) {
    await expect(service.peer({}, { action: 'command', command: 'drive-self-test', payload: invalid })).rejects.toThrow(
      'Choose one drive and a supported self-test.',
    );
  }
  expect(updates.driveTest).not.toHaveBeenCalled();
  updates.driveTest.mockResolvedValue({ accepted: true, message: 'Test requested.' });
  expect(await service.peer({}, { action: 'command', command: 'drive-self-test', payload })).toEqual({ accepted: true, message: 'Test requested.' });
  expect(updates.driveTest).toHaveBeenCalledExactlyOnceWith(payload.id, payload.kind);
});

it('updates and restarts the system of a paired server only with reviewed plans', async () => {
  const { state, updates, service } = peerFixture();
  const send = (command: string, payload: Record<string, unknown> = {}) => service.peer({}, { action: 'command', command, payload });
  state.authorize.mockRejectedValueOnce(new Error('Invalid signature'));
  await expect(send('packages-refresh')).rejects.toThrow('Invalid signature');
  expect(updates.packageRefresh).not.toHaveBeenCalled();
  state.authorize.mockResolvedValue(authority);
  for (const command of ['packages', 'packages-job', 'packages-refresh', 'packages-setup', 'restart-status', 'restart-plan'])
    await expect(send(command, { force: true })).rejects.toThrow('This request takes no options.');
  for (const payload of [{}, { names: 'bash' }, { fullUpgrade: 'yes' }, { names: ['bash'], fullUpgrade: true }])
    await expect(send('packages-plan', payload)).rejects.toThrow('Choose host packages to review.');
  for (const command of ['packages-apply', 'restart-apply'])
    for (const payload of [{}, { planId: 'plan', force: true }]) await expect(send(command, payload)).rejects.toThrow('Confirm one reviewed plan.');
  for (const call of [
    updates.packages,
    updates.packageRefresh,
    updates.packageSetup,
    updates.packagePlan,
    updates.packageApply,
    updates.restartApply,
  ])
    expect(call).not.toHaveBeenCalled();
  await send('packages-plan', { names: ['bash'] });
  await send('packages-plan', { fullUpgrade: true });
  expect(updates.packagePlan.mock.calls).toEqual([[['bash']], ['all']]);
  await send('packages-apply', { planId: 'plan' });
  expect(updates.packageApply).toHaveBeenCalledExactlyOnceWith('plan');
  await send('restart-apply', { planId: 'restart' });
  expect(updates.restartApply).toHaveBeenCalledExactlyOnceWith('restart');
});

it('suspends and turns off a paired server only on a signed request', async () => {
  const { state, updates, service } = peerFixture();
  const send = (payload: Record<string, unknown>) => service.peer({}, { action: 'command', command: 'power', payload });
  state.authorize.mockRejectedValueOnce(new Error('Invalid signature'));
  await expect(send({ action: 'suspend' })).rejects.toThrow('Invalid signature');
  state.authorize.mockResolvedValue(authority);
  for (const payload of [{}, { action: 'sleep' }, { action: 'shutdown' }, { action: 'suspend', force: true }])
    await expect(send(payload)).rejects.toThrow('Choose one power action.');
  state.read.mockResolvedValue(fromAny({ id: 'local-server', role: 'admin' }));
  await expect(service.command('local-server', 'power', { action: 'poweroff' })).rejects.toThrow('Choose one power action.');
  expect(updates.orbisPower).not.toHaveBeenCalled();
  await send({ action: 'suspend' });
  await send({ action: 'poweroff' });
  expect(updates.orbisPower.mock.calls).toEqual([['suspend'], ['poweroff']]);
});
