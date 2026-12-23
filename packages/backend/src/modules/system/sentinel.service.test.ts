import { afterEach, expect, it, vi } from 'vitest';
import * as socket from './host-socket';
import { SentinelService } from './sentinel.service';

afterEach(() => vi.restoreAllMocks());

const answer = (value: unknown) => vi.spyOn(socket, 'readHostSocket').mockImplementation(async (_path, _endpoint, parse) => parse(value) as never);

it('shows the version and state that Sentinel reports', async () => {
  answer({ schema: 'x', components: { orbis: {}, sentinel: { installedVersion: '0.9.15', availableVersion: null, state: 'healthy' } } });
  expect(await new SentinelService().read()).toEqual({ available: true, installedVersion: '0.9.15', availableVersion: null, state: 'healthy' });
});

it.each([null, {}, { components: { sentinel: { installedVersion: 1 } } }])('says it is unavailable for an answer it cannot read', async (value) => {
  answer(value);
  expect(await new SentinelService().read()).toMatchObject({ available: false, state: 'unknown' });
});
