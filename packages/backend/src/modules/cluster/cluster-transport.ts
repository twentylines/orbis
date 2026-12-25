import { isRecord, sha256Hex } from '@/common/values';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ClusterCertificate } from './cluster-certificate';

export const CLUSTER_PROTOCOL = 'orbis.cluster.v1';
export const ANSWER_PROTOCOL = 'orbis.cluster.answer.v1';
export const PAIRING_AUTH_PROTOCOL = 'orbis.cluster.account-pairing.v1';
export const pairingMessages = {
  ingress: 'Secure pairing needs a private HTTPS connection and trusted proxy setup on this server.',
  invalid: 'Pairing code or authorization expired. Generate a new code on the other server.',
  denied: 'The other server could not authorize pairing. Check its password and authentication code.',
  uncertain: 'Pairing was not confirmed. Check cluster status on both servers before reconnecting.',
  limited: 'Too many pairing attempts. Wait five minutes and generate a new code.',
  outdated: 'Update both servers and generate a new pairing code.',
};
export const digest = (value: string) => sha256Hex(value);
export const accountPairingCodeHash = (code: string) => digest(`${PAIRING_AUTH_PROTOCOL}\n${code.toUpperCase().replace(/\s/g, '')}`);
export function equalSecret(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function privateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return isIP(address) === 6 && /^(fc|fd)[0-9a-f]{2}:/i.test(address);
}

export function clusterOrigin(input: unknown, insecureLan = false): URL {
  if (typeof input !== 'string' || input.length > 2048) throw new BadRequestException('Enter the server address.');
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new BadRequestException('Enter a complete http:// or https:// server address.');
  }
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    (url.protocol === 'http:' && !insecureLan) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new BadRequestException('Use HTTPS, or explicitly allow HTTP on a trusted private LAN. Enter the server origin without a path.');
  return url;
}

export function signedHeaders(id: string, secret: string, body: string, timestamp = Date.now().toString(), nonce = randomBytes(24).toString('hex')) {
  const message = `${CLUSTER_PROTOCOL}\n${id}\n${timestamp}\n${nonce}\n${digest(body)}`;
  return {
    'x-orbis-server': id,
    'x-orbis-time': timestamp,
    'x-orbis-nonce': nonce,
    'x-orbis-signature': createHmac('sha256', secret).update(message).digest('hex'),
  };
}

export type AnswerContext = { memberId: string; adminId: string; nonce: string; secret: string };

function answerProof(protocol: string, context: AnswerContext, body: object, payload: string) {
  const { memberId, adminId, nonce, secret } = context;
  const message = JSON.stringify([protocol, memberId, adminId, nonce, digest(JSON.stringify(body)), digest(payload)]);
  return createHmac('sha256', secret).update(message).digest('hex');
}

/** Binds an answer to the one request it belongs to. */
export function signAnswer(protocol: string, context: AnswerContext, body: object, payload: unknown) {
  const encoded = JSON.stringify(payload);
  return { protocol, payload: encoded, signature: answerProof(protocol, context, body, encoded) };
}

export function verifyAnswer(protocol: string, value: unknown, context: AnswerContext, body: object): unknown {
  if (
    !isRecord(value) ||
    value.protocol !== protocol ||
    typeof value.payload !== 'string' ||
    typeof value.signature !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.signature) ||
    value.payload.length > 1_500_000 ||
    !equalSecret(value.signature, answerProof(protocol, context, body, value.payload))
  )
    return null;
  try {
    return JSON.parse(value.payload) as unknown;
  } catch {
    return null;
  }
}

/** The paired server refused the request or never received it, so it did nothing. Any other failure leaves that open. */
export class ClusterNotCarriedOutException extends ServiceUnavailableException {
  constructor(
    message: string,
    readonly kind: 'unreachable' | 'signature' | 'refused',
    /** What the paired server itself gave as the reason. */
    readonly detail?: string,
  ) {
    super(message);
  }
}

function remoteMessage(chunks: Buffer[]): unknown {
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))?.message;
  } catch {
    return undefined;
  }
}

function pairingRefusal(status: number | undefined, message: unknown) {
  if (message === pairingMessages.ingress)
    return new ForbiddenException('The other server needs private HTTPS and trusted proxy setup before pairing.');
  if (message === pairingMessages.invalid) return new UnauthorizedException(pairingMessages.invalid);
  if (status === 429) return new HttpException(pairingMessages.limited, 429);
  if (status === 401 || status === 403) return new UnauthorizedException(pairingMessages.denied);
  if (status === 404 || status === 409) return new ConflictException(pairingMessages.outdated);
  return new ServiceUnavailableException(pairingMessages.uncertain);
}

function peerRefusal(status: number | undefined, chunks: Buffer[]) {
  const reason = [400, 403, 404, 409, 422, 429].includes(status ?? 0) ? remoteMessage(chunks) : undefined;
  const detail = typeof reason === 'string' && reason.trim() && reason.length <= 512 && !/\p{Cc}/u.test(reason) ? reason.trim() : undefined;
  const message = detail ? `Paired server: ${detail}` : `The paired server refused the request (${status ?? 'no response'}).`;
  return status && status >= 400 && status < 500
    ? new ClusterNotCarriedOutException(message, status === 401 ? 'signature' : 'refused', detail)
    : new ServiceUnavailableException(message);
}

// Resolve once and pin that address for this connection; never follow redirects.
export async function clusterRequest<T>(
  origin: string,
  endpoint:
    | '/api/cluster/peer'
    | '/api/cluster/platform-access/peer'
    | '/api/cluster/settings-sync/peer'
    | '/api/cluster/pairing/challenge'
    | '/api/cluster/pairing/authorize',
  body: object,
  headers = {},
  insecureLan = false,
  certificate?: ClusterCertificate,
): Promise<T> {
  const url = clusterOrigin(origin, insecureLan);
  const accountPairing = endpoint.startsWith('/api/cluster/pairing/');
  if (accountPairing && url.protocol !== 'https:') throw new BadRequestException('Use HTTPS for account pairing.');
  if (certificate && url.protocol !== 'https:') throw new BadRequestException('A confirmed peer certificate requires HTTPS.');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const smartToolsReview = endpoint === '/api/cluster/peer' && 'command' in body && body.command === 'smart-tools-plan';
  const deadline = Date.now() + (smartToolsReview ? 60_000 : 12_000);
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
  return new Promise<T>((resolve, reject) => {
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
        rejectUnauthorized: true,
        ...(certificate ? { ca: certificate.pem } : {}),
        headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      },
      (response) => {
        let size = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) request.destroy(new Error('Cluster response exceeded its limit.'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            reject(accountPairing ? pairingRefusal(response.statusCode, remoteMessage(chunks)) : peerRefusal(response.statusCode, chunks));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
          } catch {
            reject(new ServiceUnavailableException('The paired server returned an invalid response.'));
          }
        });
      },
    );
    const timer = setTimeout(() => request.destroy(new Error('Cluster request timed out.')), Math.max(1, deadline - Date.now()));
    request.on('close', () => clearTimeout(timer));
    // Nothing of the request leaves this server before the connection stands.
    request.on('socket', (socket) =>
      socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
        connected = true;
      }),
    );
    request.on('error', () => {
      const message = 'Cannot reach the paired server. Use a hostname matching its HTTPS certificate and check certificate trust and connection.';
      reject(connected ? new ServiceUnavailableException(message) : new ClusterNotCarriedOutException(message, 'unreachable'));
    });
    request.end(data);
  });
}
