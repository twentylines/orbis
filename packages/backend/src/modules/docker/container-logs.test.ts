import { PassThrough } from 'node:stream';
import Dockerode from 'dockerode';
import { fromPartial } from '@total-typescript/shoehorn';
import { expect, it, vi } from 'vitest';
import { followOrbisLogs, joinLogFrames, readOrbisLogs } from './container-logs';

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
