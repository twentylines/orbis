import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { TransferTransport, type TransferTarget } from './transfer-transport';
import { clusterTlsFixture } from '../cluster/cluster-tls.fixture';

vi.unmock('node:fs');

let fixture: ReturnType<typeof clusterTlsFixture>;
beforeAll(() => {
  fixture = clusterTlsFixture();
});
afterAll(() => fixture?.remove());
async function serverTest(certificate: string, action: (port: string, requests: () => number) => Promise<void>) {
  let requests = 0;
  const server = https.createServer({ key: fixture.key, cert: certificate }, (_request, response) => {
    requests++;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"status":"approved"}');
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    await action(String((server.address() as AddressInfo).port), () => requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
const target = (port: string, hostname = 'source.example.test'): TransferTarget =>
  Object.freeze({
    origin: `https://${hostname}:${port}`,
    hostname,
    port,
    address: '127.0.0.1',
    family: 4,
  });
const request = (value: TransferTarget) =>
  new TransferTransport().json(value, 'request', { nonce: 'disposable-value-not-sent-before-TLS' }, AbortSignal.timeout(5000));

it('can pair through a self-signed HTTPS listener without uploading a certificate', async () => {
  await serverTest(fixture.self, async (port, requests) => {
    await expect(request(target(port))).resolves.toEqual({ status: 'approved' });
    expect(requests()).toBe(1);
  });
});
