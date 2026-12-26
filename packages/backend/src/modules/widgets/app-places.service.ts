import { isIP } from 'node:net';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppsService } from '@/modules/apps/apps.service';
import { appContainers } from '@/modules/docker/app-containers';
import { DOCKERODE } from '@/modules/docker/docker.module';
import { Inject, Injectable } from '@nestjs/common';
import type { WidgetApp } from '@runtipi/common/schemas/widgets';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { NotAsked } from './shared-reading';

type Installed = Awaited<ReturnType<AppsService['getInstalledApps']>>[number];
/** `place` changes with everything that decides who answers there: the installation, its port, its protocol and its sign-in. */
export type AppPlace = { place: string; port: number; origin: string; address: string };

/** Where the apps of this server are reached, and the proof that a port really belongs to the app. */
@Injectable()
export class AppPlacesService {
  constructor(
    private readonly apps: AppsService,
    private readonly config: ConfigurationService,
    @Inject(DOCKERODE) private readonly docker: Dockerode,
  ) {}

  /** Installed apps with this name. The same app can come from several stores. */
  async named(name: string): Promise<WidgetApp[]> {
    const installed = await this.apps.getInstalledApps({ includeDescription: false });
    return Promise.all(
      installed
        .filter(({ info }) => info.urn.split(':')[0] === name)
        .map(async (found) => {
          const entry = { app: found.info.urn as string, name: found.info.name };
          try {
            const { place, port } = await this.prove(found);
            return { ...entry, place, port };
          } catch (error) {
            if (error instanceof NotAsked) return { ...entry, problem: error.message };
            throw error;
          }
        }),
    );
  }

  /** The way to an app whose place somebody approved. */
  async find(app: string | undefined, approved: string | undefined): Promise<AppPlace> {
    const installed = await this.apps.getInstalledApps({ includeDescription: false });
    const found = installed.find(({ info }) => info.urn === app);
    if (!found) throw new NotAsked('The app of this widget is no longer installed.');
    const now = await this.prove(found);
    if (now.place !== approved)
      throw new NotAsked(
        `${found.info.name} was installed again or has another port or sign-in than the one that was approved, so Orbis did not ask it. An operator can approve it again on Home, under Edit Home, Add and Manage widgets.`,
      );
    return now;
  }

  /** The settings of an app only say which port it should have. Docker knows whether this app answers there, or something else. */
  private async prove({ app, info }: Installed): Promise<AppPlace> {
    if (app.status !== 'running') throw new NotAsked(`${info.name} is not running. Start it to see this widget.`);
    const { internalIp } = this.config.getConfig();
    if (!isIP(internalIp)) throw new NotAsked('The address of this server is not known. Check it in Settings.');
    if (!app.openPort && info.dynamic_config)
      throw new NotAsked(`The port of ${info.name} is closed, so widgets cannot read it. Open its port in its settings.`);
    const port = app.port ?? info.port;
    const { own } = await appContainers(this.docker, info.urn as AppUrn, AbortSignal.timeout(4000)).catch(() => {
      throw new NotAsked(`Docker did not say whether ${info.name} is running, so Orbis did not ask it. Orbis tries again by itself.`);
    });
    const running = own.filter(({ State }) => State === 'running');
    const reached = ['', '0.0.0.0', '::', internalIp];
    const answers =
      running.some(({ Ports }) => (Ports ?? []).some((one) => one.Type === 'tcp' && one.PublicPort === port && reached.includes(one.IP ?? ''))) ||
      // Without a network of its own, an app always uses the port it was made with.
      (port === info.port && running.some(({ HostConfig }) => HostConfig?.NetworkMode === 'host'));
    if (!port || !answers) throw new NotAsked(`${info.name} does not answer on port ${port} yet. Restart it to use its current settings.`);
    const scheme = info.https ? 'https' : 'http';
    return {
      place: [app.id, app.createdAt, scheme, port, app.enableAuth ? 'sign-in' : 'open'].join('/'),
      port,
      origin: `${scheme}://${isIP(internalIp) === 6 ? `[${internalIp}]` : internalIp}:${port}`,
      address: internalIp,
    };
  }
}
