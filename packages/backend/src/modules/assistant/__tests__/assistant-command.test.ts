import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { serverCommand } from '../assistant-host';
import { it, expect, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import { auditCommand, commandPlan, privateCommandText } from '../assistant-command';

it('keeps shell syntax exact and rejects misleading text or credentials before review', () => {
  const input = { command: 'systemctl status systemd-resolved', reason: 'Inspect the DNS listener', access: 'read' };
  expect(commandPlan(input).effects).toContainEqual({ label: 'Why', value: input.reason });
  for (const command of ['echo ' + String.fromCharCode(0x202e), 'echo --token unsafe', 'password=private-marker', 'echo {{secret:password}}']) {
    expect(() => commandPlan({ ...input, command })).toThrow();
  }
  expect(() => commandPlan({ ...input, access: 'repair' })).toThrow('Describe');
  expect(() => commandPlan({ ...input, file: '/etc/motd' })).toThrow('repair');
});

it('records exit status without including credentials, standard input or output', async () => {
  const info = vi.fn();
  const input = { command: 'echo --password private-marker', access: 'read', stdin: 'private-input' };
  await auditCommand(fromPartial({ info }), 5, 'Assistant', input, async () => ({ exit: 17, output: 'private-output' }));
  const entries = JSON.stringify(info.mock.calls);
  expect(entries).not.toContain('private-');
  expect(JSON.parse(info.mock.calls[1]?.[0].replace('Server command ', ''))).toMatchObject({
    user: 5,
    client: 'Assistant',
    exit: 17,
    at: expect.any(String),
  });
  expect(
    privateCommandText(
      'Authorization: Bearer private-marker\nAPI_KEY=private-key\n-----BEGIN PRIVATE KEY-----\nprivate-line\n-----END PRIVATE KEY-----',
    ),
  ).not.toContain('private-');
});

it('stops the service client and reads the final service state from the Host', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'command-'));
  const file = join(folder, 'sock');
  const stop = new AbortController();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('data', () => stop.abort());
    socket.once('end', () => {
      const body = JSON.stringify({ exit: -1, output: '', uncertain: true, hint: 'example.service is still restarting.' });
      socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
  try {
    server.listen(file);
    await once(server, 'listening');
    vi.stubEnv('ORBIS_HOST_SOCKET', file);
    expect(await serverCommand({ command: 'systemctl restart example', access: 'repair' }, stop.signal)).toMatchObject({
      uncertain: true,
      hint: 'example.service is still restarting.',
    });
  } finally {
    vi.unstubAllEnvs();
    server.close();
    await rm(folder, { recursive: true, force: true });
  }
});
