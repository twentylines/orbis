import { isIP } from 'node:net';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppsService } from '@/modules/apps/apps.service';
import { Injectable } from '@nestjs/common';
import type { WidgetSource } from '@runtipi/common/schemas/theme/widget-source';
import type { WidgetReading } from '@runtipi/common/schemas/widgets';
import { type Destination, fetchOwnSource, pickValues, type Secret } from './own-source';
import { NotAvailable, PlainFailure, SharedReading } from './shared-reading';
import { type ApprovedSource, WidgetLibraryService } from './widget-library.service';

const maximumAtOnce = 4;

@Injectable()
export class OwnSourcesService {
  private readonly readings = new Map<string, { digest: string; reading: SharedReading }>();
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly library: WidgetLibraryService,
    private readonly apps: AppsService,
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  /** Installed apps with this name. The same app can come from several stores. */
  async appsNamed(name: string) {
    const installed = await this.apps.getInstalledApps({ includeDescription: false });
    return installed.filter(({ info }) => info.urn.split(':')[0] === name).map(({ info }) => ({ app: info.urn as string, name: info.name }));
  }

  forget(id: string) {
    this.readings.delete(id);
  }

  async read(id: string): Promise<WidgetReading | null> {
    const approved = await this.library.source(id);
    if (!approved) {
      this.readings.delete(id);
      return null;
    }
    let known = this.readings.get(id);
    if (known?.digest !== approved.digest) {
      const reading = new SharedReading(
        approved.source.every,
        () => this.ask(id, approved.digest),
        (error) => {
          if (error instanceof PlainFailure) return error.message;
          this.logger.error(`The source of the widget ${id} could not be read`, error);
          return 'The source of this widget could not be read. Orbis tries again by itself.';
        },
      );
      known = { digest: approved.digest, reading };
      this.readings.set(id, known);
    }
    return known.reading.read();
  }

  private async approved(id: string, digest: string) {
    const approved = await this.library.source(id);
    if (approved?.digest !== digest) throw new NotAvailable('This widget was changed. Orbis reads its new source next time.');
    return approved;
  }

  /** Waiting for a turn, an app or a name takes time, so the approval is read again right before the request and before its answer counts. */
  private async ask(id: string, digest: string) {
    if (this.running >= maximumAtOnce) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.running++;
    try {
      const destination = await this.destination(await this.approved(id, digest));
      let secret: Secret | undefined;
      const answer = await fetchOwnSource(destination, async () => {
        secret = (await this.approved(id, digest)).secret?.();
        return secret;
      });
      return pickValues((await this.approved(id, digest)).source, answer, secret);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }

  private async destination({ source, app }: ApprovedSource): Promise<Destination> {
    if (source.address) return { url: new URL(source.address) };
    return this.appDestination(source, app);
  }

  /** The app itself says where it is reached, so a widget can name no other port or device. */
  private async appDestination(source: WidgetSource, urn: string | undefined): Promise<Destination> {
    const installed = await this.apps.getInstalledApps({ includeDescription: false });
    const found = installed.find(({ info }) => info.urn === urn);
    if (!found) throw new PlainFailure('The app of this widget is no longer installed.');
    const { app, info, metadata } = found;
    if (app.status !== 'running') throw new PlainFailure(`${info.name} is not running. Start it to see this widget.`);
    const { internalIp, userSettings } = this.config.getConfig();
    if (!isIP(internalIp)) throw new PlainFailure('The address of this server is not known. Check it in Settings.');
    const at = (origin: string) => {
      const url = URL.parse((source.path ?? '/').replace(/^\/+/, '/'), origin);
      if (!url || url.origin !== new URL(origin).origin) throw new PlainFailure('The path of this widget leads away from its app.');
      return { url, address: internalIp };
    };
    const host = isIP(internalIp) === 6 ? `[${internalIp}]` : internalIp;
    if (app.openPort || !info.dynamic_config) return at(`${info.https ? 'https' : 'http'}://${host}:${app.port ?? info.port}`);
    const port = userSettings.sslPort || 443;
    if (app.exposedLocal && userSettings.localDomain) return at(`https://${metadata.localSubdomain}.${userSettings.localDomain}:${port}`);
    if (app.exposed && app.domain) return at(`https://${app.domain}:${port}`);
    throw new PlainFailure(`${info.name} has no address on this server. Open its port in its settings.`);
  }
}
