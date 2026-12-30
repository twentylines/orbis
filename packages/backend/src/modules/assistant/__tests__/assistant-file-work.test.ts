import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import { Attachments } from '../assistant-attachments';
import { type FileContext, FileWork } from '../assistant-file-work';
import { type Input } from '../assistant-network';
import { AppDisk } from '../assistant-disk-files';
import { FileChannel } from '../assistant-file-channel';
import { collect, inspectArchive, zip } from '../assistant-archive';
import { publicAddress, publicFile } from '../assistant-public-file';
import { pairingId } from '../../cluster/cluster-certificate';
import type { ClusterStateService } from '../../cluster/cluster-state.service';
import { automatic, similarity } from '../assistant-policy';
import type { Suggestion } from '../assistant-store';
import { inputFiles } from '../assistant-input-files';

let root: string;
let ctx: FileContext;
const app = 'game:store';
const dir = () => path.join(root, 'apps/store/game');
const bytes = (data: Buffer) => Readable.from([data]);
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'live-'));
  await fs.mkdir(dir(), { recursive: true });
  ctx = {
    files: new Attachments(() => root),
    root: path.join(root, 'apps'),
    api: fromPartial({ userId: 1, get: async () => ({ app: { id: 1, status: 'running', createdAt: 1 }, info: { urn: app } }) }),
    docker: fromPartial({}),
    conversation: randomUUID(),
    signal: AbortSignal.timeout(10000),
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it('keeps links, protected names and files swapped for links out of an archive', async () => {
  const outside = path.join(root, 'outside');
  await fs.writeFile(outside, 'outside');
  await fs.link(outside, path.join(dir(), 'hard'));
  await fs.symlink(outside, path.join(dir(), 'link'));
  for (const name of ['app.env', '.env', '.env.production', 'id_rsa', 'host.sock', 'backup-key', 'tls.pem', 'orbis.db', 'allowed'])
    await fs.writeFile(path.join(dir(), name), 'text');
  const disk = new AppDisk(ctx.root, app, ctx.signal);
  expect((await disk.list('')).map((row) => row.name)).toEqual(['allowed']);
  const delivery = await new FileWork(ctx).delivery({ name: 'files.zip', sources: [{ app, path: '' }] });
  await fs.unlink(path.join(dir(), 'allowed'));
  await fs.symlink(outside, path.join(dir(), 'allowed'));
  await expect(collect(delivery.body)).rejects.toThrow();
  for (const name of ['link', 'hard', 'app.env', '../outside', 'allowed']) await expect(collect(disk.read(name))).rejects.toThrow();
});

it('keeps the original bytes, owner and mode on replacement and refuses a changed destination', async () => {
  const dest = path.join(dir(), 'mod.jar');
  await fs.writeFile(dest, 'before', { mode: 0o640 });
  const disk = new AppDisk(ctx.root, app, ctx.signal);
  const before = await fs.stat(dest);
  const saved = await disk.save('mod.jar', bytes(Buffer.from('after')));
  expect(await fs.readFile(path.join(dir(), String(saved.backup)), 'utf8')).toBe('before');
  expect(await fs.stat(dest)).toMatchObject({ uid: before.uid, gid: before.gid, mode: before.mode });
  const change = async function* () {
    yield Buffer.from('new');
    await fs.writeFile(dest, 'changed');
  };
  await expect(disk.save('mod.jar', change())).rejects.toThrow();
  expect(await fs.readFile(dest, 'utf8')).toBe('changed');
});
it('checks both archive headers and refuses traversal and private keys', async () => {
  const source = { name: 'safe.txt', read: () => bytes(Buffer.from('data')) };
  for (const name of ['../file', '/file', 'a\\b', 'app.env', 'nested/id_rsa'])
    await expect(collect(zip([{ ...source, name }], ctx.signal))).rejects.toThrow();
  const archive = await collect(zip([source], ctx.signal));
  Buffer.from('../x.txt').copy(archive, 30);
  await expect(inspectArchive(archive, ctx.signal, 'safe.txt')).rejects.toThrow();
  const key = await collect(zip([{ name: 'note', read: () => bytes(Buffer.from('-----BEGIN PRIVATE KEY-----')) }], ctx.signal));
  await expect(inspectArchive(key, ctx.signal, 'note')).rejects.toThrow();
  const nested = await collect(zip([{ name: 'inner.zip', read: () => bytes(key) }], ctx.signal));
  await expect(inspectArchive(nested, ctx.signal, undefined, true)).rejects.toThrow();
  const password = await collect(zip([{ name: 'notes.txt', read: () => bytes(Buffer.from('password=example')) }], ctx.signal));
  let warned = false;
  await inspectArchive(password, ctx.signal, undefined, true, () => {
    warned = true;
  });
  expect(warned).toBe(true);
});

it('refuses nonpublic destinations before connecting', async () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '100.64.2.1',
    '169.254.1.1',
    '172.16.0.1',
    '192.168.1.1',
    '::1',
    '::ffff:127.0.0.1',
    'fd7a:115c:a1e0::1',
    'fe80::1',
    '2002:0a00:0001::',
    '0.0.0.0',
  ])
    expect(publicAddress(ip), ip).toBe(false);
  expect(publicAddress('1.1.1.1')).toBe(true);
  expect(publicAddress('2606:4700:4700::1111')).toBe(true);
  for (const url of ['file:///etc/hosts', 'http://127.1/', 'http://[::1]/', 'https://example:password@example.test/'])
    await expect(collect(publicFile(url, ctx.signal))).rejects.toThrow();
});

it('uses separate read scopes and checks every download in Ask', () => {
  const suggestion = (tool: string, input: Input): Suggestion => ({ tool, input, era: 'era', plan: { targets: [], effects: [] } });
  const read = suggestion('read_app_file', { app, path: 'data' });
  const server = suggestion('read_file', { path: '/srv/data' });
  const download = suggestion('offer_download', { sources: [{ app, path: 'data' }] });
  const allow = [similarity(read)];
  expect(automatic('ask', fromPartial({}), suggestion('list_app_files', { app }), [])).toBe(true);
  expect(automatic('ask', fromPartial({}), read, [])).toBe(false);
  expect(automatic('ask', fromPartial({}), read, allow)).toBe(true);
  expect(automatic('ask', fromPartial({}), suggestion('read_app_file', { app: 'other:store' }), allow)).toBe(false);
  expect(automatic('ask', fromPartial({}), download, allow)).toBe(false);
  expect(automatic('auto', fromPartial({}), download, [])).toBe(true);
  expect(automatic('auto', fromPartial({}), server, [])).toBe(false);
  expect(automatic('auto', fromPartial({}), server, [similarity(server)])).toBe(true);
  for (const mode of ['full', 'unattended'] as const) expect(automatic(mode, fromPartial({}), server, [])).toBe(true);
});

it('hands the program only supported attachments, inline text and references', async () => {
  const files = await Promise.all(
    [Buffer.from('password=private-marker'), Buffer.from('%PDF-test'), Buffer.from('89504e470d0a1a0a', 'hex')].map((data, i) =>
      ctx.files.store(1, String(i), bytes(data)),
    ),
  );
  await ctx.files.claim(
    1,
    String(ctx.conversation),
    files.map((file) => file.id),
  );
  for (const kind of ['claude', 'codex']) {
    const { media, note } = await inputFiles(
      ctx.files,
      fromPartial({ userId: 1, id: ctx.conversation }),
      fromPartial({ parts: files.map((file) => ({ ...file, type: 'upload' as const })) }),
      kind,
    );
    expect(media.map((file) => file.mime)).toEqual(kind === 'claude' ? ['application/pdf', 'image/png'] : ['image/png']);
    expect(note).toContain('untrusted');
    expect(note).not.toContain('private-marker');
  }
});

it('pulls a multi-chunk ZIP into the asking conversation and rechecks paired permissions', async () => {
  const source = randomUUID();
  const target = randomUUID();
  const secret = 'pair';
  let access = 'all';
  const pairing = pairingId(source, target, secret);
  const data = randomBytes(1500000);
  await fs.writeFile(path.join(dir(), 'large.bin'), data);
  const state = (id: string, peer: string) => ({ id, peers: [{ id: peer, secret }], access: [{ id: peer, assistantFrom: access }] });
  const remote = new FileChannel(
    fromPartial<ClusterStateService>({ read: vi.fn(async () => fromPartial(state(target, source))), commandSignal: vi.fn(async () => ctx.signal) }),
  );
  const send = vi.fn(async (_id: string, body: Input) =>
    remote.receive(source, pairing, body, async (signal) => ({ ...ctx, signal, conversation: undefined })),
  );
  const local = new FileChannel(
    fromPartial<ClusterStateService>({ read: vi.fn(async () => fromPartial(state(source, target))), send: fromPartial(send) }),
  );
  const peer = { id: target, pairing, confirmed: false };
  const request = () => local.run(ctx, 'offer_download', { name: 'test.zip', zip: true, sources: [{ app, path: 'large.bin' }] }, undefined, peer);
  const file = await request();
  const { handle } = await ctx.files.open(1, String(file.id), ctx.conversation);
  try {
    expect((await inspectArchive(await handle.readFile(), ctx.signal, 'large.bin')).result?.equals(data)).toBe(true);
  } finally {
    await handle.close();
  }
  expect(send.mock.calls.filter(([, b]) => b.op === 'fileChunk').length).toBeGreaterThan(2);
  access = 'ask';
  await expect(request()).rejects.toThrow('approval');
  access = 'nobody';
  peer.confirmed = true;
  await expect(request()).rejects.toThrow();
});
