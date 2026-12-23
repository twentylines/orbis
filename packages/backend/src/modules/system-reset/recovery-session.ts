import http from 'node:http';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { sentinelSocket } from '../system/host-socket';

/** Sentinel checks the operator and owns every unlock. Core only asks whether this one still counts. */
export async function requireRecovery(token: unknown) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new UnauthorizedException('Unlock Sentinel again.');
  const body = JSON.stringify({ recoveryToken: token });
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const request = http.request(
      {
        socketPath: sentinelSocket() ?? '/run/orbis/sentinel.sock',
        path: '/recovery/api/session',
        method: 'POST',
        agent: false,
        signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.on('error', reject);
    request.end(body);
  }).catch(() => undefined);
  if (status === 401) throw new UnauthorizedException('Unlock Sentinel again.');
  if (status !== 204) throw new ServiceUnavailableException('Sentinel is not running. Try again in a moment.');
}
