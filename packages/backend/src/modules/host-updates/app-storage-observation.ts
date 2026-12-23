import { sha256Hex } from '@/common/values';
import { constants, type BigIntStats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type Dockerode from 'dockerode';

export class AppStorageWitnessError extends Error {
  constructor(readonly retryable = true) {
    super('The app storage binding could not be verified.');
  }
}
const invalid = (cause?: unknown) => (cause instanceof AppStorageWitnessError ? cause : new AppStorageWitnessError());
const urnPattern = /^([a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}):([a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127})(?![\s\S])/;
const canonicalPath = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.startsWith('/') &&
  value !== '/' &&
  path.posix.normalize(value) === value &&
  Buffer.byteLength(value) <= 4096 &&
  !/[\0\r\n\\]/.test(value);

export type AppStorageObservation = {
  appUrn: string;
  controller: { id: string; imageId: string; startedAt: string; definitionSha256: string };
  hostBasePath: string;
  hostPath: string;
  containerPath: string;
  directory: { device: string; inode: string };
};

const directoryIdentity = (stat: BigIntStats) => [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode].join(':');
class DirectoryPin {
  readonly handles: { name: string; handle: FileHandle; identity: string }[] = [];
  static async open(directory: string) {
    const pin = new DirectoryPin();
    try {
      if (!canonicalPath(directory) || directory.split('/').length > 128) throw invalid();
      let name = '/';
      for (const part of ['/', ...directory.split('/').filter(Boolean)]) {
        if (part !== '/') name = path.posix.join(name, part);
        const parent = pin.handles.at(-1);
        const selected = process.platform === 'linux' && parent ? `/proc/self/fd/${parent.handle.fd}/${part}` : name;
        const handle = await fs.open(selected, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const stat = await handle.stat({ bigint: true });
          if (!stat.isDirectory()) throw invalid();
          pin.handles.push({ name, handle, identity: directoryIdentity(stat) });
        } catch (error) {
          await handle.close().catch(() => {
            throw new AppStorageWitnessError(false);
          });
          throw error;
        }
      }
      await pin.verify();
      return pin;
    } catch (error) {
      await pin.close();
      throw invalid(error);
    }
  }
  async verify() {
    if (!this.handles.length) throw invalid();
    for (const item of this.handles) {
      const named = await fs.lstat(item.name, { bigint: true });
      if (
        !named.isDirectory() ||
        directoryIdentity(named) !== item.identity ||
        directoryIdentity(await item.handle.stat({ bigint: true })) !== item.identity
      )
        throw invalid();
    }
  }
  async metadata() {
    await this.verify();
    const last = this.handles.at(-1);
    if (!last) throw invalid();
    const stat = await last.handle.stat({ bigint: true });
    return { device: String(stat.dev), inode: String(stat.ino) };
  }
  async close() {
    const closed = await Promise.allSettled(this.handles.splice(0).map(({ handle }) => handle.close()));
    if (closed.some((item) => item.status === 'rejected')) throw new AppStorageWitnessError(false);
  }
}

async function observe(docker: Dockerode, appUrn: string, signal?: AbortSignal): Promise<Omit<AppStorageObservation, 'directory'>> {
  const match = urnPattern.exec(appUrn);
  if (!match) throw invalid();
  const limit = AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]);
  const self = await docker.getContainer(os.hostname()).inspect({ abortSignal: limit });
  const related = self.Mounts.filter(({ Destination }) => Destination === '/app-data' || Destination.startsWith('/app-data/'));
  const [mount] = related;
  if (!self.State.Running || related.length !== 1 || mount?.Type !== 'bind' || !mount.RW || !canonicalPath(mount.Source)) throw invalid();
  return {
    appUrn,
    controller: {
      id: self.Id,
      imageId: self.Image,
      startedAt: self.State.StartedAt,
      definitionSha256: sha256Hex(JSON.stringify([self.Config, self.HostConfig])),
    },
    hostBasePath: mount.Source,
    hostPath: `${mount.Source}/${match[2]}/${match[1]}`,
    containerPath: `/app-data/${match[2]}/${match[1]}`,
  };
}

/** Holds an app's data directory open and proves it is still the one Docker gives this container. */
export class AppStorageWitness {
  #closed = false;
  #busy = false;
  private constructor(
    private readonly options: { appUrn: string; localDirectory: string; docker: Dockerode; signal?: AbortSignal },
    private readonly pin: DirectoryPin,
    private readonly initial: Readonly<AppStorageObservation>,
  ) {}

  static async open(options: { appUrn: string; localDirectory: string; docker: Dockerode; signal?: AbortSignal }) {
    let pin: DirectoryPin | undefined;
    try {
      pin = await DirectoryPin.open(options.localDirectory);
      const initial = { ...(await observe(options.docker, options.appUrn, options.signal)), directory: await pin.metadata() };
      return new AppStorageWitness({ ...options }, pin, initial);
    } catch (error) {
      await pin?.close();
      throw invalid(error);
    }
  }

  async #verify() {
    if (this.#closed) throw invalid();
    this.options.signal?.throwIfAborted();
    const directory = await this.pin.metadata();
    const current = { ...(await observe(this.options.docker, this.options.appUrn, this.options.signal)), directory };
    if (JSON.stringify(current) !== JSON.stringify(this.initial)) throw invalid();
  }

  async use<T>(effect: (docker: Dockerode, observation: Readonly<AppStorageObservation>) => Promise<T>): Promise<T> {
    if (this.#busy || this.#closed) throw invalid();
    this.#busy = true;
    try {
      await this.#verify();
      const result = await effect(this.options.docker, this.initial);
      await this.#verify();
      return result;
    } catch (error) {
      throw invalid(error);
    } finally {
      this.#busy = false;
    }
  }

  async close() {
    if (this.#busy) throw new AppStorageWitnessError(false);
    if (this.#closed) return;
    this.#closed = true;
    await this.pin.close();
  }
}
