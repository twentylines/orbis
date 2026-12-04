import { AsyncLocalStorage } from 'node:async_hooks';
import http from 'node:http';
import { BlockList, isIP, type Socket } from 'node:net';
import path from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';

const forwardedNames = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-uri', 'x-forwarded-method'];
const forwardedFields = new Set(forwardedNames);
const maximumConcurrentInspections = 24;
const normalizeIp = (ip = '') => ip.replace(/^::ffff:(?=\d+\.)/i, '');

function configuredProxies(rules: string[]) {
  const trusted = new BlockList();
  for (const value of rules) {
    const [address, prefix] = value.split('/');
    if (!address) continue;
    const family = isIP(address);
    if (!family) continue;
    const protocol = family === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) trusted.addAddress(address, protocol);
    else trusted.addSubnet(address, Number(prefix), protocol);
  }
  return (address: string) => {
    const family = isIP(address);
    return family !== 0 && trusted.check(address, family === 4 ? 'ipv4' : 'ipv6');
  };
}

function coherentForwarding(request: Request) {
  const seen = new Set<string>();
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index]?.toLowerCase();
    if (!name || !forwardedFields.has(name)) continue;
    if (seen.has(name)) return false;
    seen.add(name);
  }
  const protocol = request.headers['x-forwarded-proto'];
  if (protocol !== undefined && protocol !== 'http' && protocol !== 'https') return false;
  const host = request.headers['x-forwarded-host'];
  if (host !== undefined && (typeof host !== 'string' || !/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?$/i.test(host) || host.length > 261))
    return false;
  const forwarded = request.headers['x-forwarded-for'];
  if (forwarded !== undefined) {
    if (typeof forwarded !== 'string' || forwarded.length > 1024) return false;
    const addresses = forwarded.split(',');
    if (addresses.length > 8 || addresses.some((address) => !isIP(address.trim()))) return false;
  }
  return true;
}

export function attestLocalGateway(socket: Socket, socketPath = process.env.ORBIS_HOST_SOCKET) {
  const source = normalizeIp(socket.remoteAddress);
  const destination = normalizeIp(socket.localAddress);
  if (!socketPath || !path.isAbsolute(socketPath) || isIP(source) !== 4 || isIP(destination) !== 4 || !socket.remotePort || socket.localPort !== 3000)
    return Promise.resolve(false);
  const body = JSON.stringify({ source, sourcePort: socket.remotePort, destination, destinationPort: socket.localPort });
  return new Promise<boolean>((resolve) => {
    const request = http.request(
      {
        socketPath,
        path: '/v1/ingress/attest',
        method: 'POST',
        signal: AbortSignal.timeout(2000),
        headers: { Host: 'orbis', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (response) => {
        response.on('error', () => resolve(false));
        let content = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          content += chunk;
          if (content.length > 128) response.destroy();
        });
        response.on('close', () => resolve(false));
        response.on('end', () => {
          try {
            const result = JSON.parse(content);
            resolve(response.statusCode === 200 && result.version === 1 && result.verified === true && Object.keys(result).length === 2);
          } catch {
            resolve(false);
          }
        });
      },
    );
    request.on('error', () => resolve(false));
    request.end(body);
  });
}

export function installVerifiedIngress(
  app: NestExpressApplication,
  explicitProxies: string[],
  verifyManagedProxy: (address: string) => Promise<string[]>,
  verifyLocalGateway = attestLocalGateway,
) {
  const context = new AsyncLocalStorage<{ source: string }>();
  const sockets = new WeakMap<Socket, { proof: Promise<boolean>; retryAfter: number }>();
  const configured = configuredProxies(explicitProxies);
  let inspections = 0;

  const trust = (address: string, index: number) => {
    const source = context.getStore()?.source;
    const ip = normalizeIp(address);
    return source !== undefined && (index === 0 ? source === ip : configured(ip));
  };
  app.set('trust proxy', trust);
  app.use(async (request: Request, _response: unknown, next: () => void) => {
    const source = normalizeIp(request.socket.remoteAddress);
    let verified = false;
    if (forwardedNames.some((name) => request.headers[name] !== undefined) && coherentForwarding(request) && source) {
      verified = configured(source);
      if (!verified) {
        let observed = sockets.get(request.socket);
        if ((!observed || observed.retryAfter <= performance.now()) && inspections < maximumConcurrentInspections) {
          inspections++;
          const socket = request.socket;
          const entry = {
            retryAfter: Number.POSITIVE_INFINITY,
            proof: Promise.resolve()
              .then(() => Promise.all([verifyManagedProxy(source), verifyLocalGateway(socket)]))
              .then(([managed, gateway]) => managed.includes(source) || gateway)
              .catch(() => false)
              .then((trusted) => {
                inspections--;
                if (!trusted) entry.retryAfter = performance.now() + 1000;
                return trusted;
              }),
          };
          sockets.set(socket, entry);
          observed = entry;
        }
        verified = (await observed?.proof) === true;
      }
    }
    delete request.headers.forwarded;
    if (!verified) {
      for (const name of forwardedNames) delete request.headers[name];
      context.exit(next);
      return;
    }
    context.run({ source }, next);
  });
}
