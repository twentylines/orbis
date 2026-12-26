import type { Request } from 'express';
import { expect, test, vi } from 'vitest';
import { OrbisPowerController } from './orbis-power.controller';
import type { HostUpdatesService } from './host-updates.service';

const orbisPower = vi.fn();
const controller = new OrbisPowerController({ orbisPower } as unknown as HostUpdatesService);
const ask = (request: object, action: string) => controller.orbisPower(request as Request, { action });

test('the signed-in owner ends Orbis, and only Sentinel or Full Control ends the server', () => {
  const owner = { dashboardSessionId: 'session' };
  for (const action of ['suspend', 'restart', 'shutdown']) ask(owner, action);
  expect(orbisPower.mock.calls).toEqual([['suspend'], ['restart'], ['shutdown']]);
  expect(() => ask(owner, 'poweroff')).toThrow('Sentinel');
  expect(() => ask({}, 'restart')).toThrow('Full Control');
  expect(() => ask({ dashboardSessionId: 'session', agent: { fullControl: false } }, 'restart')).toThrow('Full Control');
  ask({ agent: { fullControl: true } }, 'poweroff');
  expect(orbisPower).toHaveBeenCalledTimes(4);
});
