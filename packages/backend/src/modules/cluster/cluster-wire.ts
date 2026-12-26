import { hkdfSync, randomBytes } from 'node:crypto';
import { BadGatewayException, BadRequestException, HttpException, UnauthorizedException } from '@nestjs/common';
import { isRecord, sha256Hex, UUID_V4 } from '@/common/values';
import { open, seal } from '../host-transfer/transfer-channel';
import { requestFields } from '../host-transfer/receiver-request.types';

export type PeerEndpoint =
  | '/api/cluster/pairing/peer/recover'
  | '/api/cluster/peer'
  | '/api/cluster/platform-access/peer'
  | '/api/cluster/settings-sync/peer';
export type PeerIdentity = { from: string; pairing: string };
type Header = { from: string; to: string; seq: number; time: number; nonce: string };
const invalid = () => new UnauthorizedException('Invalid encrypted cluster request.');
const maxRequest = 128 * 1024;
const maxResponse = 2 * 1024 * 1024;
const key = (secret: string, path: PeerEndpoint, header: Header, purpose: string) =>
  Buffer.from(
    hkdfSync(
      'sha256',
      secret,
      header.nonce,
      JSON.stringify(['orbis.cluster.v2', path, header.from, header.to, header.seq, header.time, purpose]),
      32,
    ),
  );

function encode(key: Buffer, value: object, maximum: number) {
  const data = Buffer.from(JSON.stringify(value));
  if (data.length > maximum) throw new BadRequestException('Cluster message too large.');
  return seal(key, 0, data).toString('base64');
}

function decode(key: Buffer, data: unknown, maximum: number) {
  if (typeof data !== 'string' || data.length > 4 * Math.ceil((maximum + 16) / 3)) throw invalid();
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data || bytes.length > maximum + 16) throw invalid();
  return JSON.parse(open(key, 0, bytes).toString()) as unknown;
}

export function outbound(path: PeerEndpoint, from: string, to: string, secret: string, seq: number, address: string, body: object) {
  const header = { from, to, seq, time: Date.now(), nonce: randomBytes(24).toString('hex') };
  const data = encode(key(secret, path, header, 'request'), { address, body }, maxRequest + 4096);
  let used = false;
  return {
    packet: { ...header, data },
    read(raw: unknown) {
      try {
        if (used) throw invalid();
        const reply = requestFields(raw, ['data', 'nonce'], maxResponse);
        if (typeof reply.nonce !== 'string' || !/^[a-f0-9]{48}$/.test(reply.nonce)) throw invalid();
        const result = requestFields(
          decode(key(secret, path, header, sha256Hex(data) + reply.nonce), reply.data, maxResponse),
          ['address', 'status', 'answer'],
          maxResponse,
        );
        if (
          typeof result.address !== 'string' ||
          typeof result.status !== 'number' ||
          !Number.isInteger(result.status) ||
          (result.status !== 200 && (result.status < 400 || result.status > 599)) ||
          !('answer' in result)
        )
          throw invalid();
        used = true;
        return { address: result.address, status: result.status, answer: result.answer };
      } catch {
        throw new BadGatewayException('The paired server’s answer could not be verified. Update Orbis there and try again.');
      }
    },
  };
}

export function inbound(path: PeerEndpoint, raw: unknown, local: string, secret: string) {
  try {
    const { from, to, seq, time, nonce, data } = requestFields(raw, ['from', 'to', 'seq', 'time', 'nonce', 'data'], 180 * 1024);
    if (
      typeof from !== 'string' ||
      !UUID_V4.test(from) ||
      from === local ||
      to !== local ||
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq < 1 ||
      typeof time !== 'number' ||
      !Number.isSafeInteger(time) ||
      Math.abs(Date.now() - time) > 60_000 ||
      typeof nonce !== 'string' ||
      !/^[a-f0-9]{48}$/.test(nonce) ||
      typeof data !== 'string'
    )
      throw invalid();
    const header = { from, to, seq, time, nonce };
    const { address, body } = requestFields(
      decode(key(secret, path, header, 'request'), data, maxRequest + 4096),
      ['address', 'body'],
      maxRequest + 4096,
    );
    if (
      typeof address !== 'string' ||
      !isRecord(body) ||
      Buffer.byteLength(JSON.stringify(body)) > (path === '/api/cluster/settings-sync/peer' ? maxRequest : 100 * 1024)
    )
      throw invalid();
    return {
      from,
      seq,
      nonce,
      address,
      body,
      async respond(address: string, handle: () => Promise<unknown>) {
        let status = 200;
        let answer: unknown;
        try {
          answer = await handle();
        } catch (error) {
          status = error instanceof HttpException ? error.getStatus() : 503;
          answer = error instanceof HttpException && [400, 403, 404, 409, 422, 429].includes(status) ? error.message : null;
        }
        const nonce = randomBytes(24).toString('hex');
        return { nonce, data: encode(key(secret, path, header, sha256Hex(data) + nonce), { address, status, answer: answer ?? null }, maxResponse) };
      },
    };
  } catch {
    throw invalid();
  }
}
