import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BadRequestException, ConflictException, HttpException, Injectable } from '@nestjs/common';
import type { UserSettingsBody } from '@/app.dto';
import { TranslatableError } from '@/common/error/translatable-error';
import { traefikConfig } from '@/common/helpers/traefik-config';
import {
  checkExpectedSettings,
  ConfigurationService,
  NETWORK_SETTINGS,
  type NetworkSettings,
  parseTrustedProxyIps,
} from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LocalTlsService } from '@/core/local-tls/local-tls.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppsRepository } from '../apps/apps.repository';
import { forwardAuthProblem, isExternalForwardAuth } from '../auth/external-forward-auth';
import { HostUpdatesService } from '../host-updates/host-updates.service';

const LONGEST = 20 * 60_000;

@Injectable()
export class NetworkSettingsService {
  private followed?: { id: string; done: Promise<void> };
  /** From the first look at the settings until the change is over. */
  private changing = false;

  constructor(
    private readonly config: ConfigurationService,
    private readonly host: HostUpdatesService,
    private readonly localTls: LocalTlsService,
    private readonly filesystem: FilesystemService,
    private readonly logger: LoggerService,
    private readonly apps: AppsRepository,
  ) {}

  /** Saves settings. Those of the network only count once Host made them work, which `status` tells. */
  async save({ expected, ...body }: UserSettingsBody): Promise<{ networkChange: string | null; tailnetAddress: string | null }> {
    if (this.config.get('demoMode')) throw new TranslatableError('SERVER_ERROR_NOT_ALLOWED_IN_DEMO');
    const all = Object.entries(body).filter(([, value]) => value !== undefined);
    const isNetwork = ([key]: [string, unknown]) => (NETWORK_SETTINGS as readonly string[]).includes(key);
    const current = this.config.networkSettings();
    const network = this.checked(Object.fromEntries(all.filter(isNetwork)));
    if (expected) checkExpectedSettings(body, { ...this.config.get('userSettings'), ...current }, expected);
    const wanted = { ...current, ...network };
    const changed = NETWORK_SETTINGS.filter((key) => wanted[key] !== current[key]);
    const started = changed.length ? await this.start(Object.fromEntries(changed.map((key) => [key, wanted[key]])), expected) : null;
    const others = all.filter((entry) => !isNetwork(entry));
    if (others.length) await this.config.setUserSettings({ ...Object.fromEntries(others), ...(expected && { expected }) });
    return { networkChange: started?.id ?? null, tailnetAddress: started?.tailnetAddress ?? null };
  }

  async status(id: string) {
    if (!/^[\w-]{1,64}$/.test(id)) throw new BadRequestException('This change is no longer known.');
    const change = await this.host.networkStatus(id);
    if (change.state === 'complete' && this.followed?.id === id) await this.followed.done;
    return change;
  }

  private checked(asked: Partial<NetworkSettings>) {
    const wanted = { ...asked };
    if (wanted.domain === '') wanted.domain = 'example.com';
    if (wanted.localDomain === '') throw new BadRequestException('Orbis needs a local domain, such as orbis.lan.');
    if (wanted.trustedProxyIps !== undefined) {
      const { trustedProxyIps, invalidProxyIps } = parseTrustedProxyIps(wanted.trustedProxyIps);
      if (invalidProxyIps.length) throw new BadRequestException(`${invalidProxyIps[0]} is not an IP address or a range such as 192.168.0.0/24.`);
      wanted.trustedProxyIps = trustedProxyIps.join(', ');
    }
    return wanted;
  }

  private async start(changes: Partial<NetworkSettings>, expected?: UserSettingsBody['expected']) {
    if (this.changing) throw new ConflictException('Orbis is still working on another network setting. Wait a moment and save this again.');
    this.changing = true;
    let followed = false;
    try {
      const current = await this.host.networkSettings();
      checkExpectedSettings(changes, current, expected);
      const wanted = { ...current, ...changes };
      if (NETWORK_SETTINGS.every((key) => wanted[key] === current[key])) {
        await this.config.adoptNetworkSettings(changes);
        return null;
      }
      const started = await this.prepare(current, wanted, changes);
      const { id } = started;
      const done = this.follow(id, changes).finally(() => {
        this.changing = false;
      });
      followed = true;
      this.followed = { id, done };
      return started;
    } finally {
      if (!followed) this.changing = false;
    }
  }

  private async prepare(current: NetworkSettings, wanted: NetworkSettings, changes: Partial<NetworkSettings>) {
    if (wanted.forwardAuthUrl !== current.forwardAuthUrl && isExternalForwardAuth(wanted.forwardAuthUrl)) {
      const problem = await forwardAuthProblem(wanted.forwardAuthUrl, wanted.domain);
      if (problem) throw new BadRequestException(problem);
    }
    if (wanted.localDomain !== current.localDomain) {
      // Apps keep the old name until they restart, and the old name comes back if this fails.
      await this.localTls.ensure(wanted.localDomain, current.localDomain).catch((error) => {
        this.logger.error(error);
        throw new BadRequestException(`Orbis could not make a certificate for ${wanted.localDomain}. Use a name such as orbis.lan.`);
      });
    }
    return this.host.changeNetwork({ before: current, changes, proxyFile: await this.proxyFile(current, wanted) });
  }

  /** Someone who keeps their own proxy settings lists trusted proxies there too. */
  private async proxyFile(current: NetworkSettings, wanted: NetworkSettings) {
    if (wanted.trustedProxyIps === current.trustedProxyIps || this.config.get('userSettings').persistTraefikConfig) return null;
    const file = path.join(this.config.get('directories').appDir, 'assets', 'traefik', 'traefik.yml');
    const template = await this.filesystem.readTextFile(file);
    return template && traefikConfig(template, parseTrustedProxyIps(wanted.trustedProxyIps).trustedProxyIps);
  }

  private async follow(id: string, changes: Partial<NetworkSettings>) {
    const end = Date.now() + LONGEST;
    while (Date.now() < end) {
      await delay(500, undefined, { ref: false });
      try {
        const { state } = await this.host.networkStatus(id);
        if (state === 'running') continue;
        if (state !== 'complete') return;
        await this.config.adoptNetworkSettings(changes);
        if (changes.localDomain) await this.markApps();
        return;
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() === 409) return;
      }
    }
  }

  /** Apps learn their own local name when they start. Restarting them is up to the user. */
  private async markApps() {
    const apps = await this.apps.getApps();
    for (const app of apps.filter(({ exposedLocal, status }) => exposedLocal && status !== 'stopped'))
      await this.apps.updateAppById(app.id, { pendingRestart: true });
  }
}
