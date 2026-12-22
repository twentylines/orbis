import { beforeEach, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { RecoveryControlController } from './recovery-control.controller';
import { acquireBackupMaintenance, backupMaintenanceActive, setResetRecoveryRequired } from '@/common/backup-maintenance';
const status = vi.hoisted(() => vi.fn());
const shutdown = vi.hoisted(() => vi.fn());
vi.mock('@/common/restoration-status', () => ({ readOperationStatus: status, notifyShutdown: shutdown }));
const actor = { userId: 1, sessionBinding: 'current', securityBinding: 'current' };
const auth = { operatorActionContext: vi.fn(), verifySensitiveAction: vi.fn() };
const host = { interruptUpdate: vi.fn(), recoveryControl: vi.fn(), recoverySettings: vi.fn() };
const docker = { withDockerApp: vi.fn(), powerTarget: vi.fn() };
const controller = new RecoveryControlController(auth as never, host as never, docker as never);
const request = {} as Request;
const body = { action: 'uninstall', password: 'example', confirmation: 'UNINSTALL ORBIS', totpCode: '123456' };
beforeEach(() => {
  vi.resetAllMocks();
  auth.operatorActionContext.mockResolvedValue(actor);
  status.mockResolvedValue({ state: 'idle' });
});
it('requires an explicit dashboard removal confirmation and rejects unrecognized targets', async () => {
  for (const input of [
    { ...body, confirmation: undefined },
    { ...body, target: 'another' },
    { ...body, action: 'delete' },
    { ...body, action: 'restart' },
    { ...body, action: 'stop-orbis' },
    { ...body, password: '' },
  ]) {
    await expect(controller.control(request, input)).rejects.toThrow();
  }
  expect(auth.verifySensitiveAction).not.toHaveBeenCalled();
  expect(host.recoveryControl).not.toHaveBeenCalled();
});
it('blocks changed operators and overlapping operations', async () => {
  auth.operatorActionContext.mockResolvedValueOnce(actor).mockResolvedValueOnce({ ...actor, sessionBinding: 'expired' });
  await expect(controller.control(request, body)).rejects.toThrow();
  status.mockResolvedValueOnce({ state: 'resetting' });
  await expect(controller.control(request, body)).rejects.toThrow();
  auth.verifySensitiveAction.mockRejectedValueOnce(new Error('denied'));
  await expect(controller.control(request, body)).rejects.toThrow('denied');
  expect(host.recoveryControl).not.toHaveBeenCalled();
  expect(backupMaintenanceActive()).toBe(false);
});
it('waits for maintenance and suspends once without another confirmation', async () => {
  vi.useFakeTimers();
  const release = await acquireBackupMaintenance(new AbortController().signal);
  try {
    const { recoveryToken } = await controller.unlock(request, { password: 'fixture' });
    host.recoveryControl.mockResolvedValue({ state: 'accepted', jobId: 'job' });
    const result = controller.control(request, { action: 'suspend', recoveryToken });
    await vi.advanceTimersByTimeAsync(500);
    expect(host.recoveryControl).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(250);
    await expect(result).resolves.toMatchObject({ state: 'accepted' });
    expect(host.recoveryControl).toHaveBeenCalledExactlyOnceWith('suspend');
  } finally {
    vi.advanceTimersByTime(16000);
    vi.useRealTimers();
  }
});

it.each(['suspend', 'stop-orbis', 'restart-orbis', 'restart', 'shutdown', 'uninstall'])(
  'reauthenticates before %s and forwards no secrets',
  async (action) => {
    vi.useFakeTimers();
    try {
      host.recoveryControl.mockImplementation(async () => {
        expect(backupMaintenanceActive()).toBe(true);
        return { state: action === 'shutdown' || action === 'restart' ? 'restarting' : 'accepted', jobId: 'job' };
      });
      await controller.control(request, {
        ...body,
        action,
        confirmation: action === 'uninstall' ? body.confirmation : action === 'stop-orbis' ? 'SHUT DOWN ORBIS' : undefined,
      });
      expect(auth.verifySensitiveAction).toHaveBeenCalledExactlyOnceWith(1, 'example', '123456');
      expect(host.recoveryControl).toHaveBeenCalledExactlyOnceWith(action);
      if (action === 'shutdown' || action === 'stop-orbis') expect(shutdown).toHaveBeenCalledExactlyOnceWith(action);
      else expect(shutdown).not.toHaveBeenCalled();
      vi.advanceTimersByTime(16000);
      expect(backupMaintenanceActive()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('binds the unlock to the authenticated session, security state and operator and revokes it on lock', async () => {
  const { recoveryToken } = await controller.unlock(request, { password: 'fixture', totpCode: '123456' });
  expect(auth.verifySensitiveAction).toHaveBeenCalledExactlyOnceWith(1, 'fixture', '123456');
  for (const change of [{ userId: 2 }, { sessionBinding: 'another' }, { securityBinding: 'rotated' }]) {
    auth.operatorActionContext.mockResolvedValueOnce({ ...actor, ...change });
    await expect(controller.settings(request, { recoveryToken })).rejects.toThrow();
  }
  await expect(controller.settings(request, { recoveryToken, keepRunning: ['invalid'] })).rejects.toThrow();
  expect(host.recoverySettings).not.toHaveBeenCalled();
  await controller.settings(request, { recoveryToken, keepRunning: ['adguard:local'] });
  expect(host.recoverySettings).toHaveBeenCalledExactlyOnceWith(['adguard:local']);
  await expect(controller.control(request, { action: 'uninstall', recoveryToken })).rejects.toThrow();
  await controller.session(request, { recoveryToken });
  await controller.lock(request, { recoveryToken });
  await expect(controller.session(request, { recoveryToken })).rejects.toThrow();
  await expect(controller.control(request, { action: 'suspend', recoveryToken })).rejects.toThrow();
  expect(host.recoveryControl).not.toHaveBeenCalled();
});
it('checks the password once and expires recovery independently of the Orbis session', async () => {
  vi.useFakeTimers();
  try {
    const grant = await controller.unlock(request, { password: 'fixture' });
    host.recoveryControl.mockResolvedValue({ state: 'accepted', jobId: 'job' });
    const action = { action: 'suspend', recoveryToken: grant.recoveryToken };
    await controller.control(request, action);
    vi.advanceTimersByTime(16000);
    await controller.control(request, action);
    expect(auth.verifySensitiveAction).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(grant.lifetime);
    await expect(controller.control(request, action)).rejects.toThrow();
    expect(host.recoveryControl).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('only saves host targets resolved from a fresh inventory in an unlocked recovery session', async () => {
  const { recoveryToken } = await controller.unlock(request, { password: 'fixture' });
  const powerKey = 'a'.repeat(64);
  const id = 'b'.repeat(64);
  const choice = { id, powerKey, stop: true, ids: ['untrusted'] };
  await expect(controller.settings(request, { docker: choice })).rejects.toThrow();
  await expect(controller.settings(request, { recoveryToken, docker: { ...choice, stop: 1 } })).rejects.toThrow();
  expect(host.recoverySettings).not.toHaveBeenCalled();
  docker.withDockerApp.mockImplementation((_, run) => run());
  docker.powerTarget.mockResolvedValue({ app: { name: 'Photos', containers: [{ id: 'resolved' }] } });
  await controller.settings(request, { recoveryToken, docker: choice });
  expect(docker.powerTarget).toHaveBeenCalledWith(id, powerKey);
  expect(host.recoverySettings).toHaveBeenCalledWith(undefined, { powerKey, name: 'Photos', ids: ['resolved'] });
  await controller.settings(request, { recoveryToken, docker: { powerKey, stop: false } });
  expect(host.recoverySettings).toHaveBeenLastCalledWith(undefined, { powerKey });
});

it('allows confirmed shutdown during a stuck operation without releasing its lease or bypassing auth', async () => {
  vi.useFakeTimers();
  const release = await acquireBackupMaintenance(new AbortController().signal);
  try {
    const stop = { ...body, action: 'stop-orbis', confirmation: 'SHUT DOWN ORBIS' };
    status.mockResolvedValue({ state: 'updating' });
    auth.operatorActionContext.mockResolvedValueOnce(actor).mockResolvedValueOnce({ ...actor, sessionBinding: 'expired' });
    await expect(controller.control(request, stop)).rejects.toThrow();
    expect(host.recoveryControl).not.toHaveBeenCalled();
    host.recoveryControl.mockResolvedValue({ state: 'accepted', jobId: 'job' });
    await controller.control(request, stop);
    expect(host.recoveryControl).toHaveBeenCalledExactlyOnceWith('stop-orbis');
    expect(shutdown).toHaveBeenCalledExactlyOnceWith('stop-orbis');
    await expect(controller.control(request, stop)).rejects.toThrow();
    vi.advanceTimersByTime(16000);
    expect(backupMaintenanceActive()).toBe(true);
    expect(status).not.toHaveBeenCalled();
  } finally {
    release();
    vi.useRealTimers();
  }
});

it('binds an interruption to a specific update and an unlocked operator', async () => {
  const { recoveryToken } = await controller.unlock(request, { password: 'fixture' });
  const jobId = '332e7f58-d7a9-459a-aecb-4b5cce086d3a';
  const stop = { action: 'interrupt', confirmation: 'STOP UPDATE', recoveryToken, jobId };
  for (const invalid of [{ jobId: '*' }, { confirmation: '' }, { recoveryToken: 'expired' }, { extra: true }]) {
    await expect(controller.control(request, { ...stop, ...invalid })).rejects.toThrow();
  }
  status.mockResolvedValue({ state: 'updating' });
  await controller.control(request, stop);
  expect(host.interruptUpdate).toHaveBeenCalledExactlyOnceWith(jobId);
  expect(shutdown).not.toHaveBeenCalled();
});

it.each(['suspend', 'restart-orbis', 'restart', 'shutdown'] as const)(
  'allows Sentinel master power control (%s) to override a paused/stuck reset',
  async (action) => {
    vi.useFakeTimers();
    setResetRecoveryRequired(true);
    try {
      const { recoveryToken } = await controller.unlock(request, { password: 'fixture' });
      status.mockResolvedValue({ state: 'resetting', stage: 'recovering' });
      host.recoveryControl.mockResolvedValue({
        state: action === 'restart' || action === 'shutdown' ? 'restarting' : 'accepted',
        jobId: 'job',
      });
      await controller.control(request, { action, recoveryToken });
      expect(host.recoveryControl).toHaveBeenCalledExactlyOnceWith(action);
    } finally {
      vi.advanceTimersByTime(16000);
      setResetRecoveryRequired(false);
      vi.useRealTimers();
    }
  },
);
