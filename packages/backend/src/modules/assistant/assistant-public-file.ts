import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { ToolError } from '../agent-access/agent-input';

const blocked = new BlockList();
for (const prefix of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
]) {
  const [ip = '', bits] = prefix.split('/');
  blocked.addSubnet(ip, Number(bits), ip.includes(':') ? 'ipv6' : 'ipv4');
}
export function publicAddress(ip: string) {
  const family = isIP(ip);
  return family === 4 ? !blocked.check(ip, 'ipv4') : family === 6 && /^[23][a-f\d]{3}:/i.test(ip) && !blocked.check(ip, 'ipv6');
}
const refused = () => new ToolError('Choose a public HTTP or HTTPS file.');
export async function* publicFile(address: string, stop: AbortSignal) {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(120000)]);
  let url = URL.parse(address);
  for (let i = 0; i <= 5 && url; i++) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hostname.endsWith('.ts.net')) throw refused();
    const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true, order: 'ipv4first' });
    const chosen = addresses[0];
    if (!chosen || addresses.some((row) => !publicAddress(row.address))) throw refused();
    const target = url;
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      (target.protocol === 'https:' ? https : http)
        .get(
          target,
          {
            agent: false,
            signal,
            family: chosen.family,
            lookup: (_host, _opts, cb) => cb(null, chosen.address, chosen.family),
            headers: { 'user-agent': 'Orbis/1.0 (assistant download)', 'accept-encoding': 'identity' },
          },
          resolve,
        )
        .once('error', reject);
    });
    try {
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && response.headers.location) {
        url = URL.parse(response.headers.location, target.href);
        continue;
      }
      if (response.statusCode !== 200) throw new ToolError('The public server refused the file.');
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > 512 * 1024 ** 2) throw new ToolError('The public file exceeds 512 MiB.');
        yield chunk as Buffer;
      }
      return;
    } finally {
      response.destroy();
    }
  }
  throw refused();
}
