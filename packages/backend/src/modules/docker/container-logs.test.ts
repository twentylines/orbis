import { PassThrough, Readable } from 'node:stream';
import Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import { fromPartial } from '@total-typescript/shoehorn';
import { expect, it, vi } from 'vitest';
import { followOrbisLogs, joinLogFrames, readFailedContainers, readOrbisLogs, redactLogStream } from './container-logs';

const frame = (text: string, stream = 1) => {
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(Buffer.byteLength(text), 4);
  return Buffer.concat([header, Buffer.from(text)]);
};
const urn = 'demo:store' as AppUrn;
const containers = { a: 'runtipi', b: 'runtipi-db' } as const;
const docker = (logs: (id: string) => unknown) =>
  fromPartial<Dockerode>({
    listContainers: async () =>
      Object.entries(containers).map(([Id, service]) => fromPartial({ Id, Labels: { 'com.docker.compose.service': service } })),
    getContainer: (id: string) => fromPartial({ logs: async () => logs(id) }),
    modem: new Dockerode().modem,
  });

it('redacts a password across log chunks and drops the rest of an oversized line', async () => {
  const log = Readable.from(['prefix priv', 'ate\n', 'x'.repeat(300000), 'ate\nnext pri', 'vate']);
  let result = '';
  for await (const chunk of redactLogStream(log, (text) => text.replaceAll('private', '[hidden]'))) result += chunk;
  expect(result).toBe('prefix [hidden]\nnext [hidden]');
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
  const own = { 'runtipi.managed': 'true', 'com.docker.compose.project.working_dir': '/srv/orbis/apps/store/demo' };
  const listed = Object.keys(states).map((Id) => ({ Id, Labels: { ...own, 'com.docker.compose.service': Id } }));
  const foreign = {
    Id: 'foreign',
    Labels: { 'com.docker.compose.service': 'foreign', 'com.docker.compose.project.working_dir': '/home/someone/demo_store' },
  };
  const asked: string[] = [];
  const docker = (log: (id: string) => Readable) =>
    fromPartial<Dockerode>({
      listContainers: async () => [...listed, foreign].map((one) => fromPartial(one)),
      getContainer: (id: string) =>
        fromPartial({
          inspect: async () => {
            asked.push(id);
            return { State: states[id] ?? { ...state, ExitCode: 9 }, Config: { Tty: id === 'db' } };
          },
        }),
      modem: {
        dial: ({ path }: { path: string }, done: (error: unknown, value: unknown) => void) => done(null, log(path.split('/')[2] ?? '')),
      },
    });
  const failed = await readFailedContainers(
    urn,
    1234,
    docker((id) => Readable.from([id === 'db' ? Buffer.from('plain terminal\n') : frame(`${id} line\n`, 2)])),
  );
  expect(failed.reason).toBe('web stopped with exit code 3. db did not become ready. worker ran out of memory.');
  expect(failed.text).toBe('web  | web line\ndb  | plain terminal\nworker  | worker line');
  expect(asked, 'a project of someone else with the same name is not read').not.toContain('foreign');

  let sent = 0;
  const endless = () =>
    Readable.from(
      (function* () {
        for (;;) {
          sent += 1024;
          yield frame(`${'x'.repeat(1015)}\n`);
        }
      })(),
    );
  const cut = await readFailedContainers(urn, 1234, docker(endless));
  expect(cut.reason).toBe(failed.reason);
  expect(sent).toBeLessThan(3 * 512 * 1024);

  const started = Date.now();
  const silent = await readFailedContainers(
    urn,
    1234,
    docker(() => {
      const stream = new PassThrough();
      setTimeout(() => stream.destroy(new Error('aborted')), 50);
      return stream;
    }),
  );
  expect(silent).toEqual({ reason: failed.reason, text: '' });
  expect(Date.now() - started).toBeLessThan(2000);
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
