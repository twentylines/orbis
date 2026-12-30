import fs from 'node:fs/promises';
import path from 'node:path';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { signedInChoiceSchema, type SignedInDevices } from '@runtipi/common/schemas/signed-in';
import { type } from 'arktype';
import { readPrivateFile } from '@/common/read-private-file';
import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { SessionManager } from './session.manager';
import { neighbours } from './neighbours';
import { plainAddress, SignInGuard } from './sign-in-guard';

/** The id of a session is part of its credential, so a list only names what was made of it. */
const nameOf = (sessionId: string) => sha256Hex(sessionId).slice(0, 32);

/** Where an account is signed in, and for how long. */
@Injectable()
export class SignedInDevicesService {
  constructor(
    private readonly sessions: SessionManager,
    private readonly config: ConfigurationService,
    private readonly guard: SignInGuard,
  ) {}

  private file(userId: number) {
    return path.join(this.config.get('directories').dataDir, 'state', 'account-sign-in', `${userId}.json`);
  }

  /** One day when nobody chose, or when the choice cannot be read. */
  private async days(userId: number) {
    try {
      const { bytes } = await readPrivateFile(this.file(userId), { maximum: 1024 });
      const value = signedInChoiceSchema(JSON.parse(bytes.toString()));
      return value instanceof type.errors ? 1 : value.days;
    } catch {
      return 1;
    }
  }

  async daysFor(sessionId: string) {
    const userId = this.sessions.userOf(sessionId);
    return Number.isSafeInteger(userId) && userId > 0 ? this.days(userId) : 1;
  }

  async choose(userId: number, body: unknown) {
    const value = signedInChoiceSchema(body);
    if (value instanceof type.errors) throw new BadRequestException('Choose one day, one week or 30 days.');
    const file = this.file(userId);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writePrivateFile(file, `${JSON.stringify(value)}\n`);
  }

  /** Who was locked out matters to whoever runs the server. */
  async read(userId: number, current: string, operator = false): Promise<SignedInDevices> {
    const [days, sessions, locked, near] = await Promise.all([
      this.days(userId),
      this.sessions.signedIn(userId),
      operator ? this.guard.locked() : [],
      neighbours(),
    ]);
    const devices = sessions
      .map(({ sessionId, agent, address, signedInAt, usedAt }) => ({
        id: nameOf(sessionId),
        here: sessionId === current,
        agent,
        address: address && plainAddress(address),
        mac: near.get(plainAddress(address ?? '')) ?? null,
        signedInAt,
        usedAt,
      }))
      .sort((a, b) => Number(b.here) - Number(a.here) || (b.usedAt ?? b.signedInAt ?? 0) - (a.usedAt ?? a.signedInAt ?? 0));
    return { days, devices, locked };
  }

  /** Without an id, every device but this one. */
  async signOut(userId: number, current: string, id?: string) {
    const chosen = (await this.sessions.signedIn(userId)).filter(({ sessionId }) =>
      id === undefined ? sessionId !== current : nameOf(sessionId) === id,
    );
    if (id !== undefined && !chosen.length) throw new NotFoundException('This device is already signed out.');
    await Promise.all(chosen.map(({ sessionId }) => this.sessions.deleteSession(sessionId)));
  }
}
