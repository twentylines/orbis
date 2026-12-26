import { PassThrough, type Readable, Transform } from 'node:stream';
import Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import { appContainers } from './app-containers';

const LOG_BYTES = 256 * 1024;

export function redactLogStream(source: Readable, redact: (text: string) => string) {
  let pending = '';
  let dropping = false;
  const output = new Transform({
    decodeStrings: false,
    transform(chunk: string, _encoding, done) {
      let text = pending + chunk;
      if (dropping) {
        const end = text.indexOf('\n');
        if (end < 0) return done();
        text = text.slice(end + 1);
        dropping = false;
      }
      const end = text.lastIndexOf('\n') + 1;
      pending = text.slice(end);
      if (pending.length > LOG_BYTES) {
        dropping = true;
        pending = '';
      }
      done(null, redact(text.slice(0, end)));
    },
    flush(done) {
      done(null, redact(pending));
    },
  });
  source.once('error', (error) => output.destroy(error));
  return source.setEncoding('utf8').pipe(output);
}

/** Docker puts an eight-byte header before each piece of output unless the container has a terminal. */
export function joinLogFrames(raw: Buffer, cut = false) {
  const frames: Buffer[] = [];
  for (let offset = 0; offset < raw.length; ) {
    if (cut && offset + 8 > raw.length) break;
    const end = offset + 8 + raw.readUInt32BE(offset + 4);
    if (end > raw.length && !cut) throw new Error('Incomplete output');
    frames.push(raw.subarray(offset + 8, end));
    offset = end;
  }
  return Buffer.concat(frames);
}

// Compose only knows containers it created. Orbis starts its own, so their logs come from Docker directly.
async function orbisContainers(docker: Dockerode) {
  const found = await docker.listContainers({ all: true, filters: { label: ['com.docker.compose.project=runtipi'] } });
  return found.map((item) => ({
    name: item.Labels['com.docker.compose.service'] ?? item.Names[0]?.slice(1) ?? item.Id.slice(0, 12),
    container: docker.getContainer(item.Id),
  }));
}

/** Docker limits a log only by its lines, and a line can be as long as an app likes. Whatever came in time is used. */
export async function readBoundedLog(docker: Dockerode, id: string, since: number, abortSignal: AbortSignal, tail = 60) {
  const source = await new Promise<Readable>((resolve, reject) =>
    docker.modem.dial(
      {
        path: `/containers/${id}/logs?`,
        method: 'GET',
        isStream: true,
        abortSignal,
        options: { stdout: true, stderr: true, tail, since },
        statusCodes: { 200: true, 404: 'no such container', 500: 'server error' },
      },
      (error, value) => (error ? reject(error) : resolve(value as Readable)),
    ),
  );
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of source) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= LOG_BYTES) break;
    }
  } catch (error) {
    if (!size) throw error;
  }
  return Buffer.concat(chunks).subarray(0, LOG_BYTES);
}

/** Which containers keep an app from running, and what they printed since then. The undo of the start waits for this, so it has to be quick. */
export async function readFailedContainers(appUrn: AppUrn, since: number, docker = new Dockerode(), limit = 3000) {
  const abortSignal = AbortSignal.timeout(limit);
  const { own } = await appContainers(docker, appUrn, abortSignal);
  const failed = await Promise.all(
    own.map(async ({ Id, Labels }) => {
      const container = docker.getContainer(Id);
      const { State, Config } = await container.inspect({ abortSignal });
      const name = Labels['com.docker.compose.service'] ?? Id.slice(0, 12);
      const reason = State.OOMKilled
        ? `${name} ran out of memory.`
        : State.Running && !State.Restarting
          ? State.Health && State.Health.Status !== 'healthy' && State.Health.Status !== 'none'
            ? `${name} did not become ready.`
            : undefined
          : State.ExitCode !== 0
            ? `${name} stopped with exit code ${State.ExitCode}.`
            : undefined;
      if (!reason) return;
      const raw = await readBoundedLog(docker, Id, since, abortSignal).catch(() => Buffer.alloc(0));
      const lines = (Config.Tty ? raw : joinLogFrames(raw, true)).toString('utf8').split('\n').filter(Boolean);
      return { reason, lines: lines.map((line) => `${name}  | ${line}`) };
    }),
  );
  const found = failed.filter((item) => item !== undefined);
  return { reason: found.map(({ reason }) => reason).join(' '), text: found.flatMap(({ lines }) => lines).join('\n') };
}

type Line = { at: string; text: string };
function stamped(name: string, line: string): Line {
  const space = line.indexOf(' ');
  return { at: line.slice(0, space), text: `${name}  | ${line.slice(space + 1)}` };
}
const inOrder = (lines: Line[]) => lines.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

export async function readOrbisLogs(tail: number, docker = new Dockerode()) {
  const read = await Promise.all(
    (await orbisContainers(docker)).map(async ({ name, container }) => {
      const raw = await container.logs({
        stdout: true,
        stderr: true,
        follow: false,
        timestamps: true,
        tail,
        abortSignal: AbortSignal.timeout(10_000),
      });
      return joinLogFrames(raw)
        .toString('utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => stamped(name, line));
    }),
  );
  return inOrder(read.flat())
    .slice(-tail)
    .map(({ at, text }) => `${at} ${text}`)
    .join('\n');
}

export async function followOrbisLogs(tail: number, docker = new Dockerode()) {
  const output = new PassThrough();
  const sources: Readable[] = [];
  let history: Line[] | undefined = [];
  const release = () => {
    if (!history) return;
    const lines = inOrder(history).slice(-tail);
    history = undefined;
    if (lines.length) output.write(`${lines.map(({ text }) => text).join('\n')}\n`);
  };
  const timer = setTimeout(release, 300);
  const kill = () => {
    clearTimeout(timer);
    for (const source of sources) source.destroy();
    output.destroy();
  };
  try {
    const containers = await orbisContainers(docker);
    let open = containers.length;
    for (const { name, container } of containers) {
      const source = (await container.logs({ stdout: true, stderr: true, follow: true, timestamps: true, tail })) as unknown as Readable;
      sources.push(source);
      const lines = new PassThrough();
      docker.modem.demuxStream(source, lines, lines);
      let rest = '';
      lines.setEncoding('utf8').on('data', (chunk: string) => {
        const parts = (rest + chunk).split('\n');
        rest = parts.pop() ?? '';
        const found = parts.filter(Boolean).map((line) => stamped(name, line));
        if (history) history.push(...found);
        else if (found.length) output.write(`${found.map(({ text }) => text).join('\n')}\n`);
      });
      source.on('error', (error) => output.destroy(error));
      source.once('close', () => {
        open -= 1;
        if (open || output.destroyed) return;
        clearTimeout(timer);
        release();
        output.end();
      });
    }
  } catch (error) {
    kill();
    throw error;
  }
  return { on: output.on.bind(output), kill };
}
