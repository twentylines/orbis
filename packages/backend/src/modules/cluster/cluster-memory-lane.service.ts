import { BadGatewayException, BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { type } from 'arktype';
import { sha256Hex } from '@/common/values';
import { AuthService } from '../auth/auth.service';
import { WALLPAPER_LIMIT } from '../desktop-preferences/desktop-wallpaper-limits';
import { metadata } from '../desktop-preferences/desktop-wallpaper.service';
import { asked, back, itemPath, look, schedule, search, searched, spot, urn, uuid } from '../system-backups/history-requests';
import { HistoryService } from '../system-backups/history.service';
import { UserRepository } from '../user/user.repository';
import { UNSUPPORTED_COMMAND } from './cluster-app.schema';
import { ClusterStateService } from './cluster-state.service';
import { ClusterNotCarriedOutException } from './cluster-transport';

const request = type({
  work: "'read' | 'start' | 'cancel' | 'schedule' | 'check' | 'search' | 'browse' | 'back' | 'stop' | 'desk' | 'wallpaper'",
  'body?': 'object',
});
const work = type({ '+': 'reject', id: uuid });
const desk = type({ '+': 'reject', moment: uuid });
const wallpaper = type({ '+': 'reject', moment: uuid, hash: /^[a-f0-9]{64}$/, from: '0 <= number.integer < 33554432' });
/** A picture comes in parts that fit the answer of a paired server. */
const part = 900 * 1024;
export const laneCommand = 'memory-lane';

/** Memory Lane of a paired server, with its Home as it was. Files, recovery keys and restores of a whole server stay on the server itself. */
@Injectable()
export class ClusterMemoryLaneService {
  private picture?: { key: string; data: Promise<Buffer>; timer: ReturnType<typeof setTimeout> };

  constructor(
    private readonly state: ClusterStateService,
    private readonly history: HistoryService,
    private readonly users: UserRepository,
    private readonly auth: AuthService,
  ) {}

  /** For a person who is signed in here. */
  async ask(id: string, raw: unknown) {
    const payload = asked(request, raw);
    if (payload.work === 'back') throw new BadRequestException('Confirm this with your account password.');
    return this.send(id, payload);
  }

  async goBack(userId: number, id: string, raw: unknown, credentials: { password: string; totpCode?: string }) {
    const { credentials: _own, ...body } = asked(back, raw);
    if (!body.app) throw new BadRequestException('Restore a whole server on that server itself.');
    await this.auth.verifySensitiveAction(userId, credentials.password, credentials.totpCode);
    return this.send(id, { work: 'back', body });
  }

  async wallpaper(id: string, moment: string, hash: string) {
    const parts: Buffer[] = [];
    for (let from = 0, size = 1; from < size; ) {
      const next = (await this.send(id, asked(request, { work: 'wallpaper', body: { moment, hash, from } }))) as { size?: unknown; data?: unknown };
      const data = Buffer.from(typeof next.data === 'string' ? next.data : '', 'base64');
      if (typeof next.size !== 'number' || next.size > WALLPAPER_LIMIT || !data.length)
        throw new BadGatewayException('The wallpaper of the paired server could not be read.');
      size = next.size;
      from += data.length;
      parts.push(data);
    }
    const data = Buffer.concat(parts);
    if (sha256Hex(data) !== hash) throw new BadGatewayException('The wallpaper of the paired server could not be read.');
    return { data, mime: metadata(data, hash).mime };
  }

  /** Its parts are asked for one after the other, so the picture stays for a moment. */
  private kept(user: number, moment: string, hash: string) {
    const key = `${moment} ${hash}`;
    if (this.picture?.key !== key) {
      const data = this.history.wallpaper(user, moment, hash).then((found) => found.data);
      data.catch(() => {
        if (this.picture?.data === data) this.picture = undefined;
      });
      if (this.picture) clearTimeout(this.picture.timer);
      const timer = setTimeout(() => {
        if (this.picture?.data === data) this.picture = undefined;
      }, 60_000);
      timer.unref();
      this.picture = { key, data, timer };
    }
    return this.picture.data;
  }

  private async owner() {
    const owner = await this.users.getFirstOperator();
    if (!owner) throw new NotFoundException('This server has no operator yet.');
    return owner.id;
  }

  private async send(id: string, payload: typeof request.infer) {
    const { peers } = await this.state.read();
    if (!peers.some((peer) => peer.id === id)) throw new NotFoundException('Paired server not found.');
    try {
      return await this.state.send(id, { action: 'command', command: laneCommand, payload });
    } catch (error) {
      if (payload.work === 'read' && error instanceof ClusterNotCarriedOutException && error.detail === UNSUPPORTED_COMMAND)
        return { available: false };
      throw error;
    }
  }

  /** Carries out what the server in charge asks for. */
  async carryOut(raw: unknown) {
    const { work: kind, body } = asked(request, raw);
    switch (kind) {
      case 'read':
        return this.history.read();
      case 'start':
        return this.history.start(await this.owner());
      case 'desk':
        return this.history.desk(await this.owner(), asked(desk, body).moment);
      case 'wallpaper': {
        const { moment, hash, from } = asked(wallpaper, body);
        const data = await this.kept(await this.owner(), moment, hash);
        return { size: data.length, data: data.subarray(from, from + part).toString('base64') };
      }
      case 'cancel':
        return this.history.cancel(asked(work, body).id);
      case 'stop':
        return this.history.stopPuttingBack(asked(work, body).id);
      case 'schedule':
        return this.history.choose(asked(schedule, body));
      case 'check': {
        const { moment, app, path } = asked(look, body);
        return this.history.check(moment, urn(app), itemPath(app, path));
      }
      case 'search': {
        const { moment, name, app, limit } = searched(asked(search, body));
        return this.history.search(moment, name, limit, app);
      }
      case 'browse': {
        const { moment, app, path } = asked(spot, body);
        return this.history.browse({ moment, app: urn(app), path });
      }
      case 'back': {
        const { moment, app, path, reviewId, acceptWithoutSafety } = asked(back, body);
        if (!app) throw new BadRequestException('Restore a whole server on that server itself.');
        return this.history.putBack({ moment, app: urn(app), reviewId, acceptWithoutSafety, path: itemPath(app, path) });
      }
    }
  }
}
