import http from 'node:http';
import path from 'node:path';

type Endpoint =
  | '/v1/status'
  | '/v1/listeners'
  | '/v1/app-windows'
  | '/v1/telemetry'
  | '/v1/processes'
  | '/v1/sensors'
  | '/v1/hardware'
  | '/v1/setup-code'
  | '/v1/neighbours'
  | '/v1/drives'
  | '/v1/disk-use'
  | '/v1/tailscale/status'
  | '/v1/tailscale/apps'
  | '/v1/tailscale/containers'
  | '/v1/tailscale/peers'
  | '/v1/ai-usage'
  | '/sentinel/api/v1/status'
  | '/sentinel/api/v1/system-readings';

const patience: Partial<Record<Endpoint, number>> = {
  '/v1/listeners': 1200,
  '/v1/hardware': 800,
  '/v1/neighbours': 800,
  '/sentinel/api/v1/system-readings': 550,
  '/v1/tailscale/status': 6000,
  '/v1/tailscale/apps': 20_000,
  '/v1/tailscale/containers': 6000,
  '/v1/tailscale/peers': 6000,
  '/v1/ai-usage': 45_000,
  '/v1/disk-use': 10500,
};

export const sentinelSocket = () => {
  const host = process.env.ORBIS_HOST_SOCKET;
  return process.env.ORBIS_SENTINEL_SOCKET ?? (host && path.join(path.dirname(host), 'sentinel.sock'));
};

export async function readHostSocket<T>(
  socketPath: string | undefined,
  endpoint: Endpoint,
  parse: (value: unknown) => T,
  unavailable: (reason?: 'missing' | 'older') => T,
  body?: unknown,
): Promise<T> {
  if (!socketPath || !path.isAbsolute(socketPath) || socketPath.includes('\0')) return unavailable('missing');
  const maximum = endpoint === '/v1/drives' ? 2 * 1024 * 1024 : 256 * 1024;
  return new Promise<T>((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        path: endpoint,
        method: body === undefined ? 'GET' : 'POST',
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' } }),
        signal: AbortSignal.timeout(patience[endpoint] ?? 2000),
      },
      (response) => {
        response.on('error', reject);
        response.on('aborted', () => reject(new Error('Host sample is incomplete')));
        if (response.statusCode !== 200) {
          response.resume();
          resolve(unavailable(response.statusCode === 404 ? 'older' : undefined));
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maximum) response.destroy(new Error('Host sample exceeds limit'));
          else chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            resolve(parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
          } catch {
            reject(new Error('Invalid host sample'));
          }
        });
      },
    );
    request.on('error', reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
