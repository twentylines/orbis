import { backupMaintenanceActive } from '@/common/backup-maintenance';
import { LoggerService } from '@/core/logger/logger.service';
import { ConflictException, Injectable } from '@nestjs/common';
import type { WidgetReading } from '@runtipi/common/schemas/widgets';
import { AppPlacesService } from './app-places.service';
import { type Destination, fetchOwnSource, pickValues, type Secret } from './own-source';
import { NotAsked, NotAvailable, PlainFailure, SharedReading } from './shared-reading';
import { type ApprovedSource, WidgetLibraryService } from './widget-library.service';

const maximumAtOnce = 4;
const longestWait = 20_000;

@Injectable()
export class OwnSourcesService {
  private readonly readings = new Map<string, { approval: string; reading: SharedReading }>();
  private running = 0;
  private readonly waiting = new Set<() => void>();

  constructor(
    private readonly library: WidgetLibraryService,
    private readonly places: AppPlacesService,
    private readonly logger: LoggerService,
  ) {}

  appsNamed(name: string) {
    return this.places.named(name);
  }

  forget(id: string) {
    this.readings.delete(id);
  }

  /** `shown` is the approval whose template the viewer has. New values never go under the words of an older one. */
  async read(id: string, shown: string | undefined): Promise<WidgetReading | null> {
    const approved = await this.library.source(id);
    if (!approved) {
      this.readings.delete(id);
      return null;
    }
    const { approval } = approved;
    if (shown !== approval) throw new ConflictException('This widget was changed. Orbis loads the new version.');
    let known = this.readings.get(id);
    if (known?.approval !== approval) {
      const reading = new SharedReading(
        approved.source.every,
        () => this.ask(id, approval),
        (error) => {
          if (error instanceof PlainFailure) return error.message;
          this.logger.error(`The source of the widget ${id} could not be read`, error);
          return 'The source of this widget could not be read. Orbis tries again by itself.';
        },
        true,
      );
      known = { approval, reading };
      this.readings.set(id, known);
    }
    return known.reading.read();
  }

  private async approved(id: string, approval: string) {
    const approved = await this.library.source(id);
    if (approved?.approval !== approval) throw new NotAvailable('This widget was changed. Orbis reads its new source next time.');
    return approved;
  }

  /** A place in the queue. It is given up after a while, so that slow services cannot hold up the others for minutes. */
  private async turn() {
    if (this.running < maximumAtOnce) {
      this.running++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const next = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiting.delete(next);
        reject(new NotAsked('Other widgets wait for slow answers, so it was not the turn of this one. Orbis tries again by itself.'));
      }, longestWait);
      this.waiting.add(next);
    });
  }

  private done() {
    const [next] = this.waiting;
    if (!next) {
      this.running--;
      return;
    }
    this.waiting.delete(next);
    next();
  }

  /** Waiting for a turn, an app or a name takes time, so the approval is read again right before the request and before its answer counts. */
  private async ask(id: string, approval: string) {
    await this.turn();
    try {
      const destination = await this.destination(await this.approved(id, approval));
      let secret: Secret | undefined;
      const answer = await fetchOwnSource(destination, async () => {
        secret = (await this.approved(id, approval)).secret?.();
        // A read holds nothing up, so it must not begin while a backup, a restore or a reset has Orbis to itself.
        if (backupMaintenanceActive()) throw new NotAsked('Orbis is finishing something else first. It tries again by itself.');
        return secret;
      });
      return pickValues((await this.approved(id, approval)).source, answer, secret);
    } finally {
      this.done();
    }
  }

  private async destination({ source, app, place }: ApprovedSource): Promise<Destination> {
    if (source.address) return { url: new URL(source.address) };
    const { origin, address } = await this.places.find(app, place);
    const url = URL.parse((source.path ?? '/').replace(/^\/+/, '/'), origin);
    if (!url || url.origin !== new URL(origin).origin) throw new NotAsked('The path of this widget leads away from its app.');
    return { url, address };
  }
}
