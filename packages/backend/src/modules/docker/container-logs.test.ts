import { PassThrough } from 'node:stream';
import Dockerode from 'dockerode';
import { fromPartial } from '@total-typescript/shoehorn';
import { expect, it, vi } from 'vitest';
import { followOrbisLogs, joinLogFrames, readFailedContainers, readOrbisLogs } from './container-logs';

const frame = (text: string, stream = 1) => {
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(Buffer.byteLength(text), 4);
  return Buffer.concat([header, Buffer.from(text)]);
};
const containers = { a: 'runtipi', b: 'runtipi-db' } as const;
const docker = (logs: (id: string) => unknown) =>
  fromPartial<Dockerode>({
    listContainers: async () =>
      Object.entries(containers).map(([Id, service]) => fromPartial({ Id, Labels: { 'com.docker.compose.service': service } })),
    getContainer: (id: string) => fromPartial({ logs: async () => logs(id) }),
    modem: new Dockerode().modem,
  });

it('reads the logs of all Orbis containers in the order they happened', async () => {
  const found = await readOrbisLogs(
    3,
    docker((id) => (id === 'a' ? Buffer.concat([frame('1 one\n4 four\n'), frame('2 two\n', 2)]) : frame('3 three\n'))),
  );
  expect(found.split('\n')).toEqual(['2 runtipi  | two', '3 runtipi-db  | three', '4 runtipi  | four']);
  expect(() => joinLogFrames(frame('cut').subarray(0, 9))).toThrow('Incomplete');
});

it('names the containers that keep an app from running, with what only those printed', async () => {
  const state = { ExitCode: 0, Running: false, Restarting: false, OOMKilled: false };
  const states: Record<string, object> = {
    web: { ...state, ExitCode: 3 },
    db: { ...state, Running: true, Health: { Status: 'unhealthy' } },
    cache: { ...state, Running: true, Health: { Status: 'healthy' } },
    setup: state,
    worker: { ...state, OOMKilled: true, ExitCode: 137 },
  };
  const logs = vi.fn(async (id: string) => (id === 'db' ? Buffer.from('plain terminal\n') : frame(`${id} line\n`, 2)));
  const failed = await readFailedContainers(
    'demo_store',
    1234,
    fromPartial<Dockerode>({
      listContainers: async () => Object.keys(states).map((Id) => fromPartial({ Id, Labels: { 'com.docker.compose.service': Id } })),
      getContainer: (id: string) => fromPartial({ inspect: async () => ({ State: states[id], Config: { Tty: id === 'db' } }), logs: () => logs(id) }),
    }),
  );
  expect(failed.reason).toBe('web stopped with exit code 3. db did not become ready. worker ran out of memory.');
  expect(failed.text).toBe('web  | web line\ndb  | plain terminal\nworker  | worker line');
});

it('follows them live, history first, and ends with the last container', async () => {
  const sources = { a: new PassThrough(), b: new PassThrough() };
  const { on } = await followOrbisLogs(
    10,
    docker((id) => sources[id as 'a' | 'b']),
  );
  let seen = '';
  const ended = vi.fn();
  on('data', (chunk: Buffer) => {
    seen += chunk.toString();
  });
  on('end', ended);
  sources.a.write(frame('2 later\n'));
  sources.b.write(frame('1 ear'));
  sources.b.write(frame('ly\n'));
  await vi.waitFor(() => expect(seen).toBe('runtipi-db  | early\nruntipi  | later\n'));
  sources.a.write(frame('3 live\n'));
  await vi.waitFor(() => expect(seen).toContain('runtipi  | live\n'));
  sources.a.destroy();
  expect(ended).not.toHaveBeenCalled();
  sources.b.destroy();
  await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
});

it('lets go of every container when the page closes', async () => {
  const sources = { a: new PassThrough(), b: new PassThrough() };
  const { kill } = await followOrbisLogs(
    10,
    docker((id) => sources[id as 'a' | 'b']),
  );
  kill();
  expect(sources.a.destroyed && sources.b.destroyed).toBe(true);
});
