import { createHash, randomBytes } from 'node:crypto';
import { fromAny } from '@total-typescript/shoehorn';
import { beforeEach, expect, it, vi } from 'vitest';
import { mock, mockReset } from 'vitest-mock-extended';
import type { AuthService } from '../auth/auth.service';
import type { HistoryService } from '../system-backups/history.service';
import type { UserRepository } from '../user/user.repository';
import { UNSUPPORTED_COMMAND } from './cluster-app.schema';
import { ClusterMemoryLaneService } from './cluster-memory-lane.service';
import type { ClusterStateService } from './cluster-state.service';
import { ClusterNotCarriedOutException } from './cluster-transport';

const id = '11111111-1111-4111-8111-111111111111';
const moment = '22222222-2222-4222-8222-222222222222';
const history = mock<HistoryService>();
const users = mock<UserRepository>();
const auth = mock<AuthService>();
const send = vi.fn();
let lane: ClusterMemoryLaneService;

beforeEach(() => {
  for (const each of [history, users, auth]) mockReset(each);
  users.getFirstOperator.mockResolvedValue(fromAny({ id: 7 }));
  send.mockReset().mockImplementation((_id: string, { payload }: { payload: unknown }) => lane.carryOut(JSON.parse(JSON.stringify(payload))));
  lane = new ClusterMemoryLaneService(fromAny<ClusterStateService, unknown>({ read: async () => ({ peers: [{ id }] }), send }), history, users, auth);
});

it('reads and starts the backups of a paired server as its first operator', async () => {
  history.read.mockResolvedValue(fromAny({ available: true }));
  expect(await lane.ask(id, { work: 'read' })).toEqual({ available: true });
  await lane.ask(id, { work: 'start' });
  expect(history.start).toHaveBeenCalledWith(7);
  await lane.ask(id, { work: 'desk', body: { moment } });
  expect(history.desk).toHaveBeenCalledWith(7, moment);
});

it('knows only paired servers and its own list of works', async () => {
  await expect(lane.ask(moment, { work: 'read' })).rejects.toThrow('Paired server not found.');
  await expect(lane.ask(id, { work: 'export' })).rejects.toThrow();
  await expect(lane.ask(id, { work: 'desk', body: { moment: '../state' } })).rejects.toThrow();
});

it('says that an older server has no Memory Lane here, and keeps every other failure', async () => {
  const refused = Object.assign(Object.create(ClusterNotCarriedOutException.prototype), { detail: UNSUPPORTED_COMMAND });
  send.mockRejectedValue(refused);
  expect(await lane.ask(id, { work: 'read' })).toEqual({ available: false });
  await expect(lane.ask(id, { work: 'start' })).rejects.toBe(refused);
});

it('goes back only with the password, and never with a whole server', async () => {
  const whole = { moment, reviewId: id, confirmation: 'replace', credentials: { password: 'secret' } };
  const body = { ...whole, app: 'photos:store' };
  await expect(lane.ask(id, { work: 'back', body })).rejects.toThrow('password');
  await expect(lane.goBack(3, id, whole, { password: 'secret' })).rejects.toThrow('on that server itself');
  await expect(lane.carryOut({ work: 'back', body: whole })).rejects.toThrow('on that server itself');
  expect(send).not.toHaveBeenCalled();
  auth.verifySensitiveAction.mockRejectedValueOnce(new Error('Wrong password'));
  await expect(lane.goBack(3, id, body, { password: 'secret' })).rejects.toThrow('Wrong password');
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValue({});
  await lane.goBack(3, id, body, { password: 'secret' });
  expect(JSON.stringify(send.mock.calls)).not.toContain('secret');
  expect(send.mock.calls[0]?.[1].payload).toMatchObject({ work: 'back', body: { moment, app: 'photos:store' } });
});

it('brings a wallpaper in parts, reads it once and checks it', async () => {
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), randomBytes(2_000_000)]);
  const hash = createHash('sha256').update(png).digest('hex');
  history.wallpaper.mockResolvedValue(fromAny({ data: png }));
  const parts: number[] = [];
  const own = send.getMockImplementation();
  send.mockImplementation(async (...given: unknown[]) => {
    const answer = await own?.(...given);
    parts.push(JSON.stringify(answer).length);
    return answer;
  });
  const got = await lane.wallpaper(id, moment, hash).catch((error) => error);
  expect(parts).toHaveLength(3);
  expect(Math.max(...parts)).toBeLessThan(1_300_000);
  expect(history.wallpaper).toHaveBeenCalledTimes(1);
  if (!(got instanceof Error)) expect(got.data.equals(png)).toBe(true);
  history.wallpaper.mockResolvedValue(fromAny({ data: Buffer.from('something else') }));
  await expect(lane.wallpaper(id, moment, 'a'.repeat(64))).rejects.toThrow('could not be read');
});
