import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import http, { type IncomingMessage } from 'node:http';
import { BadRequestException, HttpException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Interrupted } from './transfer-channel';
import { isRecord } from '@/common/values';

export const transferLimits = { pendingMs: 5 * 60_000, transferMs: 60 * 60_000, bytes: 1024 ** 4, offers: 4, jobs: 16 } as const;
export type TransferTarget = Readonly<{
  origin: string;
  hostname: string;
  address: string;
  family: number;
  port: string;
}>;
type JsonPeerEndpoint = 'request' | 'reveal' | 'received' | 'user-context' | 'request-status' | 'request-cancel';
type PeerEndpoint = JsonPeerEndpoint | 'request-file';

export function privateTransferAddress(input: string) {
  const address = input.replace(/^::ffff:/i, '');
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 10 || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return isIP(address) === 6 && /^(fc|fd)[a-f0-9]{2}:/i.test(address);
}

export function transferOrigin(input: unknown) {
  if (typeof input !== 'string' || input.length > 2048)
    throw new BadRequestException('Enter the private HTTP or HTTPS address of the source server.');
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new BadRequestException('Enter a complete private HTTP or HTTPS server address.');
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.port === '0' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new BadRequestException('Use a private HTTP or HTTPS server origin without a path, credentials, query or fragment.');
  return url;
}

@Injectable()
export class TransferTransport {
  async resolve(input: unknown): Promise<TransferTarget> {
    const origin = typeof input === 'string' ? input.trim() : input;
    const url = transferOrigin(typeof origin === 'string' && !origin.includes('://') ? `http://${origin}` : origin);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = await new Promise<{ address: string; family: number }[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ServiceUnavailableException('The source server name could not be resolved in time.')), 6000);
      const operation = isIP(hostname) ? Promise.resolve([{ address: hostname, family: isIP(hostname) }]) : lookup(hostname, { all: true });
      operation
        .then(resolve, () => reject(new ServiceUnavailableException('The source server name could not be resolved.')))
        .finally(() => clearTimeout(timer));
    });
    if (!addresses.length || addresses.some(({ address }) => !privateTransferAddress(address)))
      throw new BadRequestException('Transfer requires private LAN addresses. Public, loopback, link-local and mixed DNS targets are refused.');
    const target = addresses[0];
    if (!target) throw new BadRequestException('The source server address did not resolve.');
    return Object.freeze({
      origin: url.origin,
      hostname,
      address: target.address,
      family: target.family,
      port: url.port || (url.protocol === 'http:' ? '80' : '443'),
    });
  }

  private response(target: TransferTarget, endpoint: PeerEndpoint, body: object, signal: AbortSignal, binary: boolean) {
    signal.throwIfAborted();
    const probe = endpoint === 'user-context';
    const data = probe ? '' : JSON.stringify(body);
    if (Buffer.byteLength(data) > 1024) throw new BadRequestException('The transfer peer request is too large.');
    return new Promise<IncomingMessage>((resolve, reject) => {
      const client = target.origin.startsWith('http:') ? http : https;
      const request = client.request(
        {
          hostname: target.hostname,
          port: target.port,
          family: target.family,
          lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
          path: probe ? '/api/user-context' : `/api/system-backups/transfers/peer/${endpoint}`,
          method: probe ? 'GET' : 'POST',
          agent: false,
          rejectUnauthorized: false,
          signal,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data),
            Accept: binary ? 'application/octet-stream' : 'application/json',
          },
        },
        (response) => {
          clearTimeout(headersTimer);
          response.on('error', () => undefined);
          if (response.statusCode !== 200) {
            response.destroy();
            if (response.statusCode === 429) reject(new Interrupted('Too many requests. Wait a minute and try again.'));
            else if (response.statusCode === 409) reject(new BadRequestException('Finish or cancel the existing transfer on the old server.'));
            else reject(new ServiceUnavailableException('The source refused this transfer. Check approval, expiry and the server address.'));
          } else resolve(response);
        },
      );
      const headersTimer = setTimeout(() => request.destroy(new Error('Transfer connection timed out')), 12_000);
      const deadline = setTimeout(() => request.destroy(new Error('Transfer deadline exceeded')), binary ? transferLimits.transferMs : 12_000);
      request.setTimeout(30_000, () => request.destroy(new Error('Transfer connection stalled')));
      request.on('close', () => {
        clearTimeout(headersTimer);
        clearTimeout(deadline);
      });
      request.on('error', () => reject(new Interrupted('The other server was not found. Check its address and network connection.')));
      request.end(data);
    });
  }

  async json(target: TransferTarget, endpoint: JsonPeerEndpoint, body: object, signal: AbortSignal): Promise<unknown> {
    const response = await this.response(target, endpoint, body, signal, false);
    try {
      if (response.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new Error('Invalid response type');
      let bytes = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > 16 * 1024) throw new Error('Transfer response limit exceeded');
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
      if (response.aborted && !response.complete) throw new Interrupted();
      throw new ServiceUnavailableException('The source returned an invalid transfer response.');
    } finally {
      response.destroy();
    }
  }

  async pair(target: TransferTarget, body: object) {
    try {
      const answer = await this.json(target, 'request', body, AbortSignal.timeout(12_000));
      if (isRecord(answer) && answer.version === 2) return answer;
    } catch (error) {
      if (error instanceof Interrupted || error instanceof BadRequestException) throw new BadRequestException(error.message);
    }
    const context = await this.json(target, 'user-context', {}, AbortSignal.timeout(12_000)).catch(() => null);
    if (isRecord(context) && typeof context.isConfigured === 'boolean' && typeof context.isLoggedIn === 'boolean' && isRecord(context.version)) {
      const version = process.env.ORBIS_VERSION || '0.9.15';
      throw new HttpException(`Update the other server first. Use Orbis ${version} with transfer v2 or choose a backup file instead.`, 426);
    }
    throw new BadRequestException('This address did not answer as an Orbis server. Check the address and port.');
  }

  async download(target: TransferTarget, body: object, expectedBytes: number, signal: AbortSignal) {
    const response = await this.response(target, 'request-file', body, signal, true);
    const length = response.headers['content-length'];
    if (
      response.headers['content-type']?.split(';')[0]?.trim() !== 'application/octet-stream' ||
      !length ||
      !/^\d+$/.test(length) ||
      Number(length) !== expectedBytes ||
      expectedBytes < 16 ||
      expectedBytes > transferLimits.bytes + 128 * 1024 * 1024
    ) {
      response.destroy();
      throw new BadRequestException('The source returned an invalid encrypted backup stream.');
    }
    return response;
  }
}
