import { beforeEach, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { RecoveryControlController } from './recovery-control.controller';
import { backupMaintenanceActive } from '@/common/backup-maintenance';
const status = vi.hoisted(() => vi.fn());
vi.mock('@/common/restoration-status', () => ({ readOperationStatus: status }));
const actor = { userId: 1, sessionBinding: 'current', securityBinding: 'current' };
const auth = { operatorActionContext: vi.fn(), verifySensitiveAction: vi.fn() };
const host = { recoveryControl: vi.fn() };
const controller = new RecoveryControlController(auth as never, host as never);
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
it.each(['suspend', 'stop-orbis', 'restart', 'shutdown', 'uninstall'])('reauthenticates before %s and forwards no secrets', async (action) => {
  vi.useFakeTimers();
  try {
    host.recoveryControl.mockImplementation(async () => {
      expect(backupMaintenanceActive()).toBe(true);
      return { state: 'accepted', jobId: 'job' };
    });
    await controller.control(request, {
      ...body,
      action,
      confirmation: action === 'uninstall' ? body.confirmation : action === 'stop-orbis' ? 'SHUT DOWN ORBIS' : undefined,
    });
    expect(auth.verifySensitiveAction).toHaveBeenCalledExactlyOnceWith(1, 'example', '123456');
    expect(host.recoveryControl).toHaveBeenCalledExactlyOnceWith(action);
    vi.advanceTimersByTime(16000);
    expect(backupMaintenanceActive()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
