import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { ClusterLooksService } from './cluster-looks.service';
import type { ClusterStateService } from './cluster-state.service';

const main = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(40, 1)]).toString('base64');
const roots: string[] = [];
let away = false;

async function pair() {
  const make = async (id: string, peer: string, role: string, send: unknown) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-looks-'));
    roots.push(dataDir);
    const state = {
      read: async () => ({ id, role, peers: [{ id: peer }], admin: role === 'member' ? { id: main, name: 'Atlas' } : undefined }),
      send,
    };
    const config = fromAny<ConfigurationService, unknown>({ get: () => ({ dataDir }) });
    return new ClusterLooksService(fromAny<ClusterStateService, unknown>(state), config, mock<LoggerService>());
  };
  const member = await make(other, main, 'member', vi.fn());
  const admin = await make(main, other, 'admin', async (_id: string, { payload }: { payload: unknown }) => {
    if (away) throw new Error('away');
    return member.receive(JSON.parse(JSON.stringify(payload)));
  });
  return { admin, member };
}
beforeEach(() => {
  away = false;
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it('keeps the picture the main server chose and shows it on the paired one', async () => {
  const { admin, member } = await pair();
  const look = { kind: 'device', device: 'nas', colour: 'teal' };
  const answer = await admin.choose(other, { look }).catch((error) => error);
  expect(answer).toEqual({ look });
  await vi.waitFor(async () => expect((await member.all()).get(other)).toEqual(look));
  await expect(member.choose(other, { look: null })).rejects.toThrow('Change this on Atlas.');
});

it('takes an own picture, refuses anything else, and forgets it again', async () => {
  const { admin, member } = await pair();
  await expect(admin.choose(other, { look: { kind: 'picture' } })).rejects.toThrow('Choose a picture.');
  await expect(admin.choose(other, { look: { kind: 'picture' }, picture: Buffer.from('<svg/>').toString('base64') })).rejects.toThrow(
    'PNG, JPEG or WebP',
  );
  await expect(admin.choose(other, { look: { kind: 'picture' }, picture: `${png}${'A'.repeat(100_000)}` })).rejects.toThrow();
  await admin.choose(other, { look: { kind: 'picture' }, picture: png });
  expect((await admin.picture(other)).mime).toBe('image/png');
  await vi.waitFor(async () => expect((await member.picture(other)).data.toString('base64')).toBe(png));
  await admin.choose(other, { look: null });
  await expect(admin.picture(other)).rejects.toThrow('no picture of its own');
  await vi.waitFor(async () => expect((await member.all()).has(other)).toBe(false));
});

it('tells a server that was away later, and an older choice never wins', async () => {
  const { admin, member } = await pair();
  away = true;
  await admin.choose(other, { look: { kind: 'system', system: 'debian' } });
  await admin.share();
  expect((await member.all()).size).toBe(0);
  away = false;
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
  await admin.share();
  now.mockRestore();
  expect((await member.all()).get(other)).toMatchObject({ kind: 'system' });
  await member.receive({ id: other, at: 5, look: null });
  expect((await member.all()).has(other)).toBe(true);
});
