import path from 'node:path';
import type { Readable } from 'node:stream';
import type Dockerode from 'dockerode';
import { type Row, collect, tar } from './assistant-archive';
import { hostFile } from './assistant-host';
import { type Input, endpoints } from './assistant-network';
import { AppDisk } from './assistant-disk-files';
import { safeName, segments, unsafePath } from './assistant-safe-path';
import { ToolError } from '../agent-access/agent-input';

export interface Disk {
  list(path: string): Promise<Row[]>;
  stat(path: string): Promise<Omit<Row, 'name'>>;
  read(path: string): AsyncIterable<Buffer>;
}
class HostDisk implements Disk {
  constructor(
    private readonly root: string,
    private readonly signal: AbortSignal,
  ) {}
  private open(file: string, op: 'stat' | 'list' | 'read') {
    const name = path.join(this.root, ...segments(file));
    return hostFile(name, op, this.signal);
  }
  async stat(file: string): Promise<Row> {
    return JSON.parse((await collect(await this.open(file, 'stat'), 4096)).toString());
  }
  async list(file: string): Promise<Row[]> {
    return (JSON.parse((await collect(await this.open(file, 'list'), 4 * 1024 ** 2)).toString()) as Row[]).filter((row) => safeName(row.name));
  }
  async *read(file: string) {
    yield* await this.open(file, 'read');
  }
}

const hidden =
  /^\/(?:root|home|etc\/(?:ssh|wireguard|orbis|ssl\/private|sudoers|credstore)|proc|sys|run|boot|dev|var\/(?:run|lib\/(?:docker|orbis)|backups|spool)|opt\/orbis)(?:\/|$)/;
const within = (file: string, dir: string) => dir === '/' || file === dir || file.startsWith(dir + '/');
class ContainerDisk implements Disk {
  constructor(
    private readonly container: Dockerode.Container,
    private readonly root: string,
    private readonly mounts: string[],
    private readonly signal: AbortSignal,
  ) {}
  private async check(file: string) {
    const full = path.join(this.root, ...segments(file));
    if (hidden.test(full) || this.mounts.some((m) => within(full, m))) throw unsafePath();
    let name = '/';
    let row: Row = { name: '', size: 0, folder: true };
    for (const part of full.split('/').filter(Boolean)) {
      name = path.join(name, part);
      const response = await this.container.infoArchive({ path: name, abortSignal: this.signal });
      response.resume();
      const info = JSON.parse(Buffer.from(response.headers['x-docker-container-path-stat'], 'base64').toString());
      if (info.linkTarget || info.name !== part || info.mode & 0x7ff00000) throw unsafePath();
      row = { name: part, size: info.size, folder: !!(info.mode & 0x80000000), changed: Date.parse(info.mtime) };
    }
    return { row, full };
  }
  async stat(file: string) {
    return (await this.check(file)).row;
  }
  private async scan(file: string, listing: boolean) {
    const { row, full } = await this.check(file);
    if (row.folder !== listing || this.mounts.some((m) => within(m, full))) throw unsafePath();
    const archive = (await this.container.getArchive({ path: full, abortSignal: this.signal })) as Readable;
    const rows: Row[] = [];
    let data: Buffer | undefined;
    await tar(archive, this.signal, async (item, body) => {
      if (listing) {
        const name = item.name.slice(row.name ? row.name.length + 1 : 0);
        if (safeName(name) && !hidden.test(path.join(full, name))) rows.push({ ...item, name });
      } else {
        if (item.folder || item.name !== row.name || data) throw unsafePath();
        data = await collect(body);
      }
    });
    const final = await this.check(file);
    if (final.row.size !== row.size || final.row.changed !== row.changed || (!listing && data?.length !== row.size)) throw unsafePath();
    return { rows, data };
  }
  async list(file: string) {
    return (await this.scan(file, true)).rows;
  }
  async *read(file: string) {
    const { data } = await this.scan(file, false);
    if (!data) throw unsafePath();
    yield data;
  }
}

export class FilePlaces {
  constructor(
    private readonly docker: Dockerode,
    private readonly root: string,
    private readonly signal: AbortSignal,
  ) {}
  async services(app: string) {
    const [name = '', store = ''] = app.split(':');
    const own = path.join(this.root, store, name);
    const places = await endpoints(this.docker, app, 0, this.signal);
    return Promise.all(
      places.map(async (place) => {
        const container = this.docker.getContainer(place.id);
        const info = await container.inspect({ abortSignal: this.signal });
        const mounts = info.Mounts ?? [];
        const approved = new Set<string>();
        for (const mount of mounts) {
          if (mount.Type !== 'volume' || !mount.Name) continue;
          const volume = await this.docker.getVolume(mount.Name).inspect();
          if (
            volume.Driver === 'local' &&
            !Object.keys(volume.Options ?? {}).length &&
            volume.Labels?.['com.docker.compose.project'] === `${name}_${store}`
          )
            approved.add(mount.Destination);
        }
        return {
          approved,
          service: place.service,
          container,
          mounts,
          wide:
            info.HostConfig.Privileged ||
            info.HostConfig.PidMode === 'host' ||
            mounts.some(
              (m) =>
                !approved.has(m.Destination) &&
                (m.Type !== 'bind' ||
                  !m.Source ||
                  (hidden.test(m.Source) && !within(m.Source, own)) ||
                  m.Source === '/' ||
                  (!within(m.Source, own) && !m.Source.split('/').slice(1).every(safeName))),
            ),
        };
      }),
    );
  }
  async mounts(app: string) {
    return (await this.services(app)).map(({ service, mounts }) => ({
      service,
      mounts: mounts
        .filter((m) => m.Destination.split('/').slice(1).every(safeName) && !hidden.test(m.Destination) && m.Source && !m.Source.endsWith('.sock'))
        .map((m) => m.Destination),
    }));
  }
  async disk(input: Input): Promise<Disk> {
    if (!input.app) return new HostDisk('/', this.signal);
    const app = String(input.app);
    if (!input.container && !input.mount) return new AppDisk(this.root, app, this.signal);
    const services = (await this.services(app)).filter((s) => !input.service || s.service === input.service);
    const [service] = services;
    if (!service || services.length !== 1) throw new ToolError('Choose one service from list_app_files.');
    if (input.container) {
      if (service.wide) throw unsafePath();
      return new ContainerDisk(
        service.container,
        '/',
        service.mounts.map((m) => m.Destination),
        this.signal,
      );
    }
    const mount = service.mounts.find((m) => m.Destination === input.mount);
    if (!mount || !mount.Source || !mount.Destination.startsWith('/') || hidden.test(mount.Destination)) throw unsafePath();
    const [name, store] = app.split(':');
    const prefix = within(mount.Source, `${this.root}/${store}/${name}`) ? `${this.root}/${store}/${name}` : `/app-data/${store}/${name}`;
    const index = mount.Source.lastIndexOf(prefix);
    if (index >= 0 && within(mount.Source.slice(index), prefix)) {
      const base = mount.Source.slice(index + prefix.length).replace(/^\//, '');
      const disk = new AppDisk(this.root, app, this.signal);
      const at = (file: string) => [base, file].filter(Boolean).join('/');
      return { list: (p) => disk.list(at(p)), stat: (p) => disk.stat(at(p)), read: (p) => disk.read(at(p)) };
    }
    if (service.approved.has(mount.Destination) && !service.wide) {
      return new ContainerDisk(
        service.container,
        mount.Destination,
        service.mounts.filter((m) => m !== mount).map((m) => m.Destination),
        this.signal,
      );
    }
    if (mount.Type !== 'bind' || !mount.Source.startsWith('/') || mount.Source === '/' || hidden.test(mount.Source)) throw unsafePath();
    segments(mount.Source.slice(1));
    return new HostDisk(mount.Source, this.signal);
  }
}
