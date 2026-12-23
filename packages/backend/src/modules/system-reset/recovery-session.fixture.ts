import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

/** A Sentinel that accepts exactly one unlock. */
export async function sentinelFixture(token = 'a'.repeat(64)) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-sentinel-'));
  const socket = path.join(directory, 'sentinel.sock');
  const previous = process.env.ORBIS_SENTINEL_SOCKET;
  const server = http.createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const valid = request.method === 'POST' && request.url === '/recovery/api/session' && JSON.parse(text).recoveryToken === token;
    response.writeHead(valid ? 204 : 401).end();
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  process.env.ORBIS_SENTINEL_SOCKET = socket;
  return {
    recoveryToken: token,
    close: async () => {
      if (previous === undefined) delete process.env.ORBIS_SENTINEL_SOCKET;
      else process.env.ORBIS_SENTINEL_SOCKET = previous;
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}
