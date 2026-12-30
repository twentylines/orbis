import { fromAny } from '@total-typescript/shoehorn';
import type { Request } from 'express';
import { beforeEach, expect, it, vi } from 'vitest';
import { TranslatableError } from '@/common/error/translatable-error';
import { HostUpdatesController } from './host-updates.controller';

const auth = { verifySensitiveAction: vi.fn() };
const host = { changeSsh: vi.fn(async (enabled: boolean) => ({ available: true, enabled, user: null, address: null })) };
const none = fromAny<never, unknown>({});
const controller = new HostUpdatesController(fromAny(host), none, none, none, fromAny(auth));
const request = fromAny<Request, unknown>({ authMethod: 'session', user: { id: 7, operator: true } });
beforeEach(() => vi.clearAllMocks());

it('turns SSH on only after the right password', async () => {
  await expect(controller.changeSsh({ enabled: true }, request)).rejects.toThrow('needs your account password');
  auth.verifySensitiveAction.mockRejectedValueOnce(new TranslatableError('AUTH_ERROR_INVALID_PASSWORD', {}, 400));
  await expect(controller.changeSsh({ enabled: true, password: 'wrong' }, request)).rejects.toThrow('AUTH_ERROR_INVALID_PASSWORD');
  expect(host.changeSsh).not.toHaveBeenCalled();
  await expect(controller.changeSsh({ enabled: true, password: 'right', totpCode: '123456' }, request)).resolves.toMatchObject({ enabled: true });
  expect(auth.verifySensitiveAction).toHaveBeenLastCalledWith(7, 'right', '123456');
});

it('turns SSH off at once, and takes nothing else', async () => {
  await expect(controller.changeSsh({ enabled: false }, request)).resolves.toMatchObject({ enabled: false });
  expect(auth.verifySensitiveAction).not.toHaveBeenCalled();
  for (const body of [null, {}, { enabled: 'on' }, { enabled: false, force: true }])
    await expect(controller.changeSsh(body, request)).rejects.toThrow('Turn SSH on or off.');
});
