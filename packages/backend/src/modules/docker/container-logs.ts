import { PassThrough, type Readable } from 'node:stream';
import Dockerode from 'dockerode';

/** Docker puts an eight-byte header before each piece of output unless the container has a terminal. */
export function joinLogFrames(raw: Buffer) {
  const frames: Buffer[] = [];
  for (let offset = 0; offset < raw.length; ) {
    const end = offset + 8 + raw.readUInt32BE(offset + 4);
    if (end > raw.length) throw new Error('Incomplete output');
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

/** Which containers keep an app from running, and what they printed since then. */
export async function readFailedContainers(project: string, since: number, docker = new Dockerode()) {
  const abortSignal = AbortSignal.timeout(10_000);
  const listed = await docker.listContainers({ all: true, filters: { label: [`com.docker.compose.project=${project}`] }, abortSignal });
  const failed = await Promise.all(
    listed.map(async ({ Id, Labels }) => {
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
      const raw = await container.logs({ stdout: true, stderr: true, follow: false, tail: 60, since, abortSignal });
      const lines = (Config.Tty ? raw : joinLogFrames(raw)).toString('utf8').split('\n').filter(Boolean);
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
