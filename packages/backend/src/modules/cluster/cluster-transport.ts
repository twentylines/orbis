import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ClusterCertificate } from './cluster-certificate';
import type { PeerEndpoint, PeerIdentity, outbound } from './cluster-wire';
import { transferOrigin } from '../host-transfer/transfer-transport';

export function privateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return isIP(address) === 6 && /^(fc|fd)[0-9a-f]{2}:/i.test(address);
}

/** An address inside the Tailscale network. */
export function overTailnet(origin: string) {
  const host = URL.parse(origin)?.hostname.replace(/^\[|\]$/g, '') ?? '';
  const [a, b = 0] = isIP(host) === 4 ? host.split('.').map(Number) : [];
  return host.endsWith('.ts.net') || (a === 100 && b >= 64 && b <= 127) || host.startsWith('fd7a:115c:a1e0:');
}

export function clusterOrigin(input: unknown) {
  if (typeof input !== 'string' || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(input))
    throw new BadRequestException('Enter a private HTTP or HTTPS server address without a path.');
  const url = transferOrigin(input);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !privateAddress(host)) throw new BadRequestException('Use a private LAN or VPN address.');
  return url;
}

/** The paired server refused the request or never received it, so it did nothing. Any other failure leaves that open. */
export class ClusterNotCarriedOutException extends ServiceUnavailableException {
  constructor(
    message: string,
    readonly kind: 'unreachable' | 'signature' | 'refused',
    /** What the paired server itself gave as the reason. */
    readonly detail?: string,
    readonly peerStatus?: number,
  ) {
    super(message);
  }
}

/** Orbis is suspended there. Its Sentinel answers in its place. */
export class ClusterSuspendedException extends ClusterNotCarriedOutException {
  constructor() {
    super('Orbis is suspended on the paired server.', 'unreachable');
  }
}

export function peerRefusal(status: number, reason: unknown) {
  const detail =
    [400, 403, 404, 409, 422, 429].includes(status) && typeof reason === 'string' && reason.trim() && reason.length <= 512 && !/\p{Cc}/u.test(reason)
      ? reason.trim()
      : undefined;
  const message = detail ? `Paired server: ${detail}` : `The paired server refused the request (${status ?? 'no response'}).`;
  return status && status >= 400 && status < 500
    ? new ClusterNotCarriedOutException(message, status === 401 ? 'signature' : 'refused', detail, status)
    : new ServiceUnavailableException(message);
}

type PairingEndpoint = `/api/cluster/pairing/peer/${'request' | 'reveal' | 'status' | 'confirm' | 'cancel' | 'hello' | 'allow'}`;
/** A suspended server answers it with its Sentinel. */
type WakeEndpoint = '/recovery/api/wake';
export const outdated = 'Update Orbis on the other server and try again.';
export const privateLanRequired = 'Use a private LAN connection.';

function refusedLan(body: Buffer[]) {
  try {
    return JSON.parse(Buffer.concat(body).toString('utf8'))?.message === privateLanRequired;
  } catch {
    return false;
  }
}

/** The host service of a small server reads every package source before it answers. */
const hostWork = new Map([
  ['smart-tools-plan', 60_000],
  ['packages', 210_000],
  ['packages-plan', 310_000],
  ['packages-apply', 70_000],
  ['packages-refresh', 70_000],
  ['refresh-apps', 60_000],
  ['packages-setup', 70_000],
  ['memory-lane', 60_000],
]);

export async function clusterRequest<T>(
  origin: string,
  endpoint: PeerEndpoint,
  body: object,
  channel: PeerIdentity & ReturnType<typeof outbound>,
  learn: (address: string) => Promise<void>,
  certificate?: ClusterCertificate,
  signal?: AbortSignal,
  connecting?: number,
): Promise<T> {
  const patience = 'command' in body && typeof body.command === 'string' ? hostWork.get(body.command) : undefined;
  const raw = await post(origin, endpoint, channel.packet, certificate, patience, signal, connecting);
  const result = channel.read(raw);
  if (result.status !== 200) throw peerRefusal(result.status, result.answer);
  await learn(result.address);
  return result.answer as T;
}

export async function post(
  origin: string,
  endpoint: PeerEndpoint | PairingEndpoint | WakeEndpoint,
  body: object,
  certificate?: ClusterCertificate,
  patience = 12_000,
  signal?: AbortSignal,
  /** Shorter when there is another way to that server. */
  connecting = patience,
): Promise<unknown> {
  const url = clusterOrigin(origin);
  const pairing = endpoint.startsWith('/api/cluster/pairing/');
  if (certificate && url.protocol !== 'https:') throw new BadRequestException('A confirmed peer certificate requires HTTPS.');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const deadline = Date.now() + patience;
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await new Promise<LookupAddress[]>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new ClusterNotCarriedOutException('The server name could not be resolved in time.', 'unreachable')),
          6000,
        );
        lookup(hostname, { all: true })
          .then(resolve, () => reject(new ClusterNotCarriedOutException('The server name could not be resolved.', 'unreachable')))
          .finally(() => clearTimeout(timer));
      });
  if (!addresses.length || addresses.some(({ address }) => !privateAddress(address))) {
    throw new BadRequestException('Pairing currently supports private LAN or VPN addresses. Loopback, link-local and public targets are refused.');
  }
  const target = addresses[0];
  if (!target) throw new BadRequestException('The server address did not resolve.');
  const data = JSON.stringify(body);
  return new Promise<unknown>((resolve, reject) => {
    let connected = false;
    const request = (url.protocol === 'https:' ? https : http).request(
      {
        hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: endpoint,
        method: 'POST',
        family: target.family,
        lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
        agent: false,
        signal,
        rejectUnauthorized: !pairing,
        ...(certificate ? { ca: certificate.pem } : {}),
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      },
      (response) => {
        let size = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > (pairing ? 8192 : 2 * 1024 * 1024)) request.destroy(new Error('Cluster response exceeded its limit.'));
          else chunks.push(chunk);
        });
        response.on('error', () => reject(new ServiceUnavailableException('The server connection closed.')));
        response.on('end', () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            const status = response.statusCode;
            if (endpoint === '/api/cluster/pairing/peer/recover' && (status === 401 || status === 404))
              reject(new HttpException('Unknown pairing request.', status));
            else if (status === 503 && response.headers['x-orbis-suspended'] === '1') reject(new ClusterSuspendedException());
            else if (status === 404 || status === 401 || status === 405)
              reject(pairing ? new ConflictException(outdated) : new BadGatewayException(outdated));
            else if (pairing && status === 429) reject(new HttpException('Too many pairing requests. Wait a minute.', 429));
            else if (pairing && status === 403) {
              const message = refusedLan(chunks)
                ? 'The other server could not verify the private LAN connection. Update Orbis on that server and use its local address.'
                : 'The other server refused pairing. Check its address and proxy settings.';
              reject(new ForbiddenException(message));
            } else if (pairing && status === 409) reject(new ConflictException('The other server is already paired or has a pending request.'));
            else reject(new ServiceUnavailableException(`The paired server refused the request (${status}).`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new ServiceUnavailableException('The paired server returned an invalid response.'));
          }
        });
      },
    );
    const timer = setTimeout(() => request.destroy(new Error('Cluster request timed out.')), Math.max(1, deadline - Date.now()));
    const early = setTimeout(() => connected || request.destroy(new Error('Cluster connection timed out.')), Math.min(connecting, patience));
    request.on('close', () => {
      clearTimeout(timer);
      clearTimeout(early);
    });
    // Nothing of the request leaves this server before the connection stands.
    request.on('socket', (socket) =>
      socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
        connected = true;
      }),
    );
    request.on('error', () => {
      const message =
        url.protocol === 'https:' && !pairing
          ? 'Cannot reach the paired server. Check the hostname matching its HTTPS certificate and certificate trust.'
          : 'Cannot reach the paired server. Check its address and connection.';
      reject(connected ? new ServiceUnavailableException(message) : new ClusterNotCarriedOutException(message, 'unreachable'));
    });
    request.end(data);
  });
}
