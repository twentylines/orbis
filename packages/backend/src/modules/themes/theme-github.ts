import { absent, readPrivateFile } from '@/common/read-private-file';
import { syncDirectory } from '@/common/sync-directory';
import { isRecord } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ThemeGithubCode, ThemeGithubPoll, ThemeGithubState } from '@runtipi/common/schemas/theme/publishing';
import fs from 'node:fs/promises';
import path from 'node:path';

export const storeRepository = 'twentylines/orbis-themes';
const clientId = '';
const reconnect = 'GitHub access ended. Connect again or use the ZIP.';
const unavailable = 'GitHub publishing is unavailable for this store.';
const badReply = 'GitHub did not confirm the request.';
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
export const loginPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/;
type Account = { id: number; login: string };
type Tokens = { access: string; refresh?: string; expires?: number; until?: number };
type Access = Account & Tokens;
type Pending = { owner: number; session: string; device: string; expiresAt: number; interval: number; next: number };

export class GithubProblem extends ServiceUnavailableException {
  constructor(
    message = badReply,
    readonly code = 0,
  ) {
    super(message);
  }
}

async function request(url: string, method: string, data?: object, access?: string) {
  try {
    const response = await fetch(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(45000),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'Orbis-theme-publisher',
        ...(access && { Authorization: `Bearer ${access}` }),
      },
      ...(data && { body: JSON.stringify(data) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new GithubProblem(response.status === 401 ? reconnect : `GitHub refused the request (${response.status}).`, response.status);
    }
    return response.status === 204 ? null : ((await response.json()) as unknown);
  } catch (error) {
    if (error instanceof GithubProblem) throw error;
    throw new GithubProblem();
  }
}

function tokens(reply: unknown): Tokens {
  if (!isRecord(reply) || typeof reply.access_token !== 'string' || !reply.access_token) throw new GithubProblem();
  const access = reply.access_token;
  if (reply.expires_in === undefined) return { access };
  if (!positive(reply.expires_in) || typeof reply.refresh_token !== 'string' || !positive(reply.refresh_token_expires_in)) throw new GithubProblem();
  return {
    access,
    refresh: reply.refresh_token,
    expires: Date.now() + reply.expires_in * 1000,
    until: Date.now() + reply.refresh_token_expires_in * 1000,
  };
}

export type Github = Account & { api: (route: string, method?: string, data?: object) => Promise<unknown> };

export class ThemeGithub {
  private pending?: Pending;
  private readonly file: string;
  private readonly encryption: EncryptionService;
  private readonly client = process.env.ORBIS_THEME_GITHUB_CLIENT_ID?.trim() ?? clientId;

  constructor(
    config: ConfigurationService,
    private readonly repository: string | null,
  ) {
    this.file = path.join(config.get('directories').dataDir, 'state', 'themes', 'github.json');
    this.encryption = new EncryptionService(config);
  }

  private salt(owner: number) {
    return `orbis-theme-github:${owner}:${this.client}`;
  }

  private async read(owner: number) {
    if (!this.client || this.repository !== storeRepository) return null;
    try {
      const found = await readPrivateFile(this.file, { maximum: 32768 }).catch(absent);
      if (!found) return null;
      const saved: Access = JSON.parse(this.encryption.decrypt(found.bytes.toString(), this.salt(owner)));
      if (!positive(saved.id) || !loginPattern.test(saved.login) || !saved.access || (saved.until && saved.until <= Date.now()))
        throw new GithubProblem(reconnect);
      return saved;
    } catch {
      throw new GithubProblem(reconnect);
    }
  }

  private async save(owner: number, saved: Access) {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await writePrivateFile(this.file, this.encryption.encrypt(JSON.stringify(saved), this.salt(owner)));
  }

  async state(owner: number): Promise<ThemeGithubState> {
    const available = !!this.client && this.repository === storeRepository;
    try {
      const saved = await this.read(owner);
      return { available, login: saved?.login ?? null, problem: null };
    } catch {
      return { available, login: null, problem: reconnect };
    }
  }

  async connect(owner: number, session: string): Promise<ThemeGithubCode> {
    if (!this.client || this.repository !== storeRepository) throw new ConflictException(unavailable);
    const result = await request('https://github.com/login/device/code', 'POST', { client_id: this.client });
    if (
      !isRecord(result) ||
      typeof result.device_code !== 'string' ||
      typeof result.user_code !== 'string' ||
      !positive(result.expires_in) ||
      !positive(result.interval)
    )
      throw new GithubProblem();
    const expiresAt = Date.now() + result.expires_in * 1000;
    const interval = result.interval;
    this.pending = { owner, session, device: result.device_code, expiresAt, interval, next: Date.now() + interval * 1000 };
    return { code: result.user_code, address: 'https://github.com/login/device', expiresAt, interval };
  }

  private exchange(data: object) {
    return request('https://github.com/login/oauth/access_token', 'POST', { client_id: this.client, ...data });
  }

  async poll(owner: number, session: string): Promise<ThemeGithubPoll> {
    const flow = this.pending;
    if (!flow || flow.owner !== owner || flow.session !== session || flow.expiresAt <= Date.now())
      throw new ConflictException('The GitHub code expired. Connect again.');
    const waiting = () => ({ available: true, waiting: true, interval: flow.interval, login: null, problem: null });
    if (Date.now() < flow.next) return waiting();
    flow.next = Date.now() + flow.interval * 1000;
    const reply = await this.exchange({ device_code: flow.device, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    if (isRecord(reply) && reply.error) {
      if (reply.error === 'authorization_pending') return waiting();
      if (reply.error === 'slow_down') {
        flow.interval = Math.max(flow.interval + 5, positive(reply.interval) ? reply.interval : 0);
        flow.next = Date.now() + flow.interval * 1000;
        return waiting();
      }
      this.pending = undefined;
      throw new ConflictException(
        reply.error === 'access_denied'
          ? 'GitHub access was declined.'
          : reply.error === 'device_flow_disabled'
            ? 'Enable Device Flow in the GitHub App.'
            : 'The GitHub code is invalid or expired. Connect again.',
      );
    }
    this.pending = undefined;
    const grant = tokens(reply);
    const user = await request('https://api.github.com/user', 'GET', undefined, grant.access);
    if (!isRecord(user) || !positive(user.id) || typeof user.login !== 'string' || !loginPattern.test(user.login)) throw new GithubProblem();
    await this.save(owner, { id: user.id, login: user.login, ...grant });
    return { available: true, waiting: false, interval: 0, login: user.login, problem: null };
  }

  async disconnect() {
    this.pending = undefined;
    if (
      await fs
        .unlink(this.file)
        .then(() => true)
        .catch(absent)
    )
      await syncDirectory(path.dirname(this.file));
    return {
      disconnected: true,
      revoke: 'https://github.com/settings/apps/authorizations',
      message: 'In GitHub, open Authorized GitHub Apps and revoke the Orbis theme app.',
    };
  }

  async account(owner: number): Promise<Github | null> {
    const saved = await this.read(owner);
    if (!saved) return null;
    const { id, login } = saved;
    if (saved.expires && saved.expires <= Date.now() + 60000) {
      const reply = await this.exchange({ grant_type: 'refresh_token', refresh_token: saved.refresh });
      if (isRecord(reply) && reply.error) {
        await this.disconnect();
        throw new GithubProblem(reconnect);
      }
      const fresh = tokens(reply);
      await this.save(owner, { id, login, ...fresh });
      saved.access = fresh.access;
    }
    return {
      id,
      login,
      api: async (route, method, data) => {
        try {
          return await request(`https://api.github.com/${route}`, method ?? 'GET', data, saved.access);
        } catch (error) {
          if (error instanceof GithubProblem && error.code === 401) await this.disconnect();
          throw error;
        }
      },
    };
  }
}
