import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReceiverRequestService } from './receiver-request.service';
import { ephemeral } from './transfer-channel';
import { transferLimits } from './transfer-transport';

const address = '192.168.20.10';
const credentials = { password: 'example account password' };
const auth = { verifySensitiveAction: vi.fn() };
const backups = { startTransferExport: vi.fn() };
let source: ReceiverRequestService;
beforeEach(() => {
  vi.resetAllMocks();
  source = new ReceiverRequestService(backups as never, {} as never, auth as never, {} as never);
});
afterEach(async () => {
  await source.onModuleDestroy();
  vi.useRealTimers();
});

function pair(receiver = ephemeral()) {
  const offer = source.peerRequest({ version: 2, commit: receiver.commit }, address);
  const { id, key } = offer;
  const channel = receiver.agree(id, key, receiver.key, receiver.opening, 'receiver');
  const proof = channel.request(id, 'status');
  const reveal = { id, key: receiver.key, opening: receiver.opening, proof };
  const state = channel.read(source.reveal(reveal, address), proof.seq);
  expect(state).toMatchObject({ status: 'awaiting-approval' });
  expect(state).not.toHaveProperty('digits');
  return { channel, id, reveal, offer };
}

it('only accepts one opening and fresh authenticated controls from the paired private peer', async () => {
  const { channel, id, reveal } = pair();
  expect(() => source.reveal(reveal, address)).toThrow();
  const request = channel.request(id, 'status');
  expect(() => source.peerStatus(request, '192.168.1.2')).toThrow();
  expect(() => source.peerCancel(request, address)).toThrow();
  const reply = source.peerStatus(request, address);
  expect(channel.read(reply, request.seq)).toMatchObject({ status: 'awaiting-approval' });
  expect(() => source.peerStatus(request, address)).toThrow();
  expect(() => channel.read(reply, request.seq + 1)).toThrow();
  await expect(source.peerFile(channel.request(id, 'file'), address)).rejects.toThrow();
  expect(backups.startTransferExport).not.toHaveBeenCalled();
});

it('rejects a substituted opening and displays nothing before proof of possession', () => {
  const first = ephemeral();
  const second = ephemeral();
  const offer = source.peerRequest({ version: 2, commit: first.commit }, address);
  expect(() => source.reveal({ id: offer.id, key: second.key, opening: second.opening }, address)).toThrow();
  expect(source.list(1).incoming).toEqual([]);
});

it('two independent pairings with substituted keys display different digits and cannot authorize an export', async () => {
  const receiver = ephemeral();
  const substitute = ephemeral();
  const { id, channel, offer } = pair(substitute);
  const other = ephemeral();
  const screen = receiver.agree(id, other.key, receiver.key, receiver.opening, 'receiver');
  expect(offer.key).not.toBe(other.key);
  expect(source.list(1).incoming[0]?.digits).toBe(channel.digits);
  expect(screen.digits).not.toBe(channel.digits);
  await expect(source.approve(id, 1, credentials, screen.digits)).rejects.toThrow('digits do not match');
  await source.reject(id, 1, credentials);
  const request = channel.request(id, 'status');
  expect(channel.read(source.peerStatus(request, address), request.seq)).toMatchObject({ status: 'rejected' });
  await expect(source.peerFile(channel.request(id, 'file'), address)).rejects.toThrow();
  expect(backups.startTransferExport).not.toHaveBeenCalled();
});

it('reserves one approval, binds ownership and can stop while exporting', async () => {
  const { id, channel } = pair();
  const cancel = vi.fn(async () => {});
  backups.startTransferExport.mockResolvedValue({ requestId: id, ready: new Promise(() => {}), progress: () => ({ stage: 'copy' }), cancel });
  const approval = source.approve(id, 1, credentials, channel.digits);
  await expect(source.approve(id, 2, credentials, channel.digits)).rejects.toThrow();
  await approval;
  expect(source.list(2).incoming).toHaveLength(0);
  expect(() => source.cancelIncoming(id, 2)).toThrow();
  source.cancelIncoming(id, 1);
  expect(cancel).toHaveBeenCalledOnce();
  expect(source.list(1).incoming[0]?.status).toBe('cancelled');
});

it('expires unapproved requests and limits outstanding commitments', () => {
  vi.useFakeTimers();
  const { id } = pair();
  const offer = { version: 2, commit: ephemeral().commit };
  expect(() => source.peerRequest(offer, address)).toThrow();
  expect(() => source.peerRequest(offer, '8.8.8.8')).toThrow();
  for (let i = 1; i < transferLimits.offers; i++) source.peerRequest({ version: 2, commit: ephemeral().commit }, `192.168.1.${i}`);
  expect(() => source.peerRequest(offer, '192.168.2.2')).toThrow();
  vi.advanceTimersByTime(transferLimits.pendingMs + 1);
  expect(source.list(1).incoming[0]).toMatchObject({ id, status: 'expired' });
});

it('rejects changed, missing, repeated, reordered or truncated records and a missing or repeated end mark', async () => {
  const a = ephemeral();
  const b = ephemeral();
  const id = randomUUID();
  const sender = a.agree(id, a.key, b.key, b.opening, 'sender');
  const receiver = b.agree(id, a.key, b.key, b.opening, 'receiver');
  const bytes = randomBytes(2 * 256 * 1024 + 13);
  const stream = sender.stream(1, 0, bytes.length);
  const chunks = await Array.fromAsync(stream.records(Readable.from([bytes]), true, vi.fn()));
  const [first, second, last, end] = chunks as [Buffer, Buffer, Buffer, Buffer];
  const read = (pieces: Buffer[], attempt = 1) =>
    buffer(Readable.from(receiver.stream(attempt, 0, bytes.length).records(Readable.from(pieces), false, vi.fn())));
  expect(Buffer.concat(chunks).length).toBe(stream.length);
  expect((await read(chunks)).equals(bytes)).toBe(true);
  const changed = Buffer.from(first);
  changed[0] = (changed[0] ?? 0) ^ 1;
  for (const pieces of [
    [changed, second, last, end],
    [second, last, end],
    [first, first, last, end],
    [second, first, last, end],
    [first, second, last],
    [first, second, last, end, end],
    [first.subarray(1)],
  ])
    await expect(read(pieces)).rejects.toThrow();
  await expect(read(chunks, 2)).rejects.toThrow();
});

it('allows another password attempt and keeps an oversized export off the wire', async () => {
  const { id, channel } = pair();
  backups.startTransferExport.mockRejectedValueOnce(new Error('Password refused'));
  await expect(source.approve(id, 1, credentials, channel.digits)).rejects.toThrow('Password refused');
  const cancel = vi.fn(async () => {});
  backups.startTransferExport.mockResolvedValue({ requestId: id, ready: Promise.resolve({ bytes: transferLimits.bytes + 1 }), cancel });
  await source.approve(id, 1, credentials, channel.digits);
  expect(source.list(1).incoming[0]).toMatchObject({ status: 'failed', totalBytes: null });
  await expect(source.peerFile(channel.request(id, 'file'), address)).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
});
