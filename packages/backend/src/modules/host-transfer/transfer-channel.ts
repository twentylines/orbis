import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import type { Readable } from 'node:stream';
import { BadRequestException } from '@nestjs/common';
import { requestFields, requestId, requestSecret } from './receiver-request.types';

const chunkSize = 256 * 1024;
const tagSize = 16;
const invalid = () => new BadRequestException('The connection could not be verified. Compare the digits and start again.');
const derive = (secret: Buffer, salt: string, purpose: string) => Buffer.from(hkdfSync('sha256', secret, salt, `Orbis transfer v2 ${purpose}`, 32));
export const commitment = (key: string, opening: string) => createHash('sha256').update(`Orbis transfer v2 receiver${key}${opening}`).digest('hex');

export function ephemeral(purpose: 'transfer' | 'cluster' = 'transfer') {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const key = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url').toString('hex');
  const opening = randomBytes(32).toString('hex');
  return {
    key,
    opening,
    commit: commitment(key, opening),
    agree(id: string, sender: string, receiver: string, reveal: string, role: 'sender' | 'receiver') {
      try {
        if (![sender, receiver, reveal].every(requestSecret) || sender === receiver) throw invalid();
        const other = role === 'sender' ? receiver : sender;
        const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(other, 'hex').toString('base64url') } });
        const shared = diffieHellman({ privateKey, publicKey });
        const secret = derive(shared, [id, sender, receiver, reveal].join('/'), purpose === 'transfer' ? 'session' : 'cluster pairing');
        shared.fill(0);
        return new Channel(secret);
      } catch {
        throw invalid();
      }
    },
  };
}

function nonce(counter: number) {
  const bytes = Buffer.alloc(12);
  bytes.writeBigUInt64BE(BigInt(counter), 4);
  return bytes;
}

export function seal(key: Buffer, counter: number, data: Buffer) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce(counter));
  return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

export function open(key: Buffer, counter: number, bytes: Buffer) {
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, nonce(counter));
    cipher.setAuthTag(bytes.subarray(-tagSize));
    return Buffer.concat([cipher.update(bytes.subarray(0, -tagSize)), cipher.final()]);
  } catch {
    throw invalid();
  }
}

export type Control = 'status' | 'cancel' | 'file' | 'received' | 'pair' | 'confirm' | 'allow';
export class Channel {
  private counter = 0;
  readonly digits: string;
  constructor(private readonly secret: Buffer) {
    this.digits = String(derive(secret, '', 'digits').readUIntBE(0, 6) % 1_000_000).padStart(6, '0');
  }

  destroy() {
    this.secret.fill(0);
  }

  pairingSecret() {
    return derive(this.secret, '', 'cluster peer').toString('hex');
  }

  request(id: string, action: Control, offset = 0, payload?: object) {
    const seq = ++this.counter;
    const data = seal(derive(this.secret, '', 'request'), seq, Buffer.from(JSON.stringify({ action, offset, payload })));
    return { id, seq, data: data.toString('base64') };
  }

  accept(input: Record<string, unknown>, expected: Control) {
    const { seq, data } = input;
    if (
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq <= this.counter ||
      typeof data !== 'string' ||
      Buffer.from(data, 'base64').toString('base64') !== data
    )
      throw invalid();
    const body = JSON.parse(open(derive(this.secret, '', 'request'), seq, Buffer.from(data, 'base64')).toString());
    if (body.action !== expected || !Number.isSafeInteger(body.offset) || body.offset < 0) throw invalid();
    if (
      (expected === 'pair' || expected === 'allow') !== (body.payload !== undefined) ||
      Object.keys(body).some((key) => !['action', 'offset', 'payload'].includes(key))
    )
      throw invalid();
    this.counter = seq;
    return { seq, offset: body.offset as number, payload: body.payload as unknown };
  }

  reply(seq: number, payload: object) {
    return { seq, data: seal(derive(this.secret, '', 'reply'), seq, Buffer.from(JSON.stringify(payload))).toString('base64') };
  }

  read(input: unknown, expected: number, terminal = true) {
    const { seq, data } = requestFields(input, ['seq', 'data'], 8192);
    if ((seq !== expected && (!terminal || seq !== 0)) || typeof data !== 'string' || Buffer.from(data, 'base64').toString('base64') !== data)
      throw invalid();
    return JSON.parse(open(derive(this.secret, '', 'reply'), seq, Buffer.from(data, 'base64')).toString()) as unknown;
  }

  stream(seq: number, offset: number, total: number) {
    if (offset > total || (offset !== total && offset % chunkSize !== 0)) throw invalid();
    const key = derive(this.secret, [seq, offset, total].join('/'), 'archive');
    const length = total - offset + (Math.ceil((total - offset) / chunkSize) + 1) * tagSize;
    async function* records(input: Readable, sending: boolean, progress: (bytes: number) => void) {
      let position = offset;
      let index = 0;
      let buffered = 0;
      let ended = false;
      const block = Buffer.allocUnsafe(chunkSize + tagSize);
      try {
        for await (const piece of input) {
          const bytes = Buffer.from(piece);
          let start = 0;
          while (start < bytes.length) {
            if (ended || (sending && position === total)) throw invalid();
            const size = Math.min(chunkSize, total - position);
            const needed = size + (sending ? 0 : tagSize);
            const count = Math.min(bytes.length - start, needed - buffered);
            bytes.copy(block, buffered, start, start + count);
            buffered += count;
            start += count;
            if (buffered === needed) {
              const data = (sending ? seal : open)(key, index++, block.subarray(0, needed));
              buffered = 0;
              position += size;
              progress(position);
              if (size === 0) ended = true;
              else yield data;
            }
          }
        }
        if (buffered || position !== total || (!sending && !ended)) throw new Interrupted();
        if (sending) yield seal(key, index, Buffer.alloc(0));
      } finally {
        key.fill(0);
        input.destroy();
      }
    }
    return { length, records };
  }
}

export class Interrupted extends Error {}

export function offer(purpose: 'transfer' | 'cluster') {
  const pending = ephemeral(purpose);
  const id = randomUUID();
  return { pending, reply: { version: 2, id, key: pending.key } };
}

export function acceptOffer(pair: ReturnType<typeof ephemeral>, input: unknown, payload?: object) {
  const { version, id, key } = requestFields(input, ['version', 'id', 'key']);
  if (version !== 2 || !requestId(id) || !requestSecret(key)) throw invalid();
  const channel = pair.agree(id, key, pair.key, pair.opening, 'receiver');
  const proof = channel.request(id, payload ? 'pair' : 'status', 0, payload);
  return { id, channel, reveal: { id, key: pair.key, opening: pair.opening, proof } };
}

export function openOffer(source: { pending?: ReturnType<typeof ephemeral>; commit: string }, body: unknown, action: 'pair' | 'status') {
  const { id, key, opening, proof } = requestFields(body, ['id', 'key', 'opening', 'proof'], action === 'pair' ? 8192 : 1024);
  const pair = source.pending;
  if (!pair || !requestId(id) || !requestSecret(key) || !requestSecret(opening) || commitment(key, opening) !== source.commit) throw invalid();
  const channel = pair.agree(id, pair.key, key, opening, 'sender');
  const input = requestFields(proof, ['id', 'seq', 'data'], action === 'pair' ? 8192 : 1024);
  if (input.id !== id) throw invalid();
  const { seq, payload, offset } = channel.accept(input, action);
  if (offset !== 0 || seq !== 1) throw invalid();
  source.pending = undefined;
  return { channel, seq, payload };
}
