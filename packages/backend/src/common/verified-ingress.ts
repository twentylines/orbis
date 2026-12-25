import { AsyncLocalStorage } from 'node:async_hooks';
import { BlockList, isIP, type Socket } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';
import { isDoorKey } from './door-key';

const forwardedNames = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-uri', 'x-forwarded-method'];
const forwardedFields = new Set(forwardedNames);
const maximumConcurrentInspections = 24;
const normalizeIp = (ip = '') => ip.replace(/^::ffff:(?=\d+\.)/i, '');

function configuredProxies(read: () => string[]) {
  let known: string[] | undefined;
  let trusts = (_address: string) => false;
  return (address: string) => {
    const rules = read();
    if (rules !== known) [known, trusts] = [rules, trustedAddresses(rules)];
    return trusts(address);
  };
}

function trustedAddresses(rules: string[]) {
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

export function installVerifiedIngress(
  app: NestExpressApplication,
  explicitProxies: () => string[],
  verifyManagedProxy: (address: string) => Promise<string[]>,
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
      verified = configured(source) || isDoorKey(request.headers['x-orbis-door']);
      if (!verified) {
        let observed = sockets.get(request.socket);
        if ((!observed || observed.retryAfter <= performance.now()) && inspections < maximumConcurrentInspections) {
          inspections++;
          const entry = {
            retryAfter: Number.POSITIVE_INFINITY,
            proof: Promise.resolve()
              .then(() => verifyManagedProxy(source))
              .then((managed) => managed.includes(source))
              .catch(() => false)
              .then((trusted) => {
                inspections--;
                if (!trusted) entry.retryAfter = performance.now() + 1000;
                return trusted;
              }),
          };
          sockets.set(request.socket, entry);
          observed = entry;
        }
        verified = (await observed?.proof) === true;
      }
    }
    delete request.headers.forwarded;
    delete request.headers['x-orbis-door'];
    if (!verified) {
      for (const name of forwardedNames) delete request.headers[name];
      context.exit(next);
      return;
    }
    context.run({ source }, next);
  });
}
