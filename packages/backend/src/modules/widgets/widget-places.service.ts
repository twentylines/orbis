import fs from 'node:fs/promises';
import path from 'node:path';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { requireRevision, revisionOf } from '@/common/revision';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { BadRequestException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { placeSizes, type WidgetPlace, type WidgetPlaceContent, type WidgetPlaces, widgetPlaces } from '@runtipi/common/schemas/widgets';
import { type } from 'arktype';
import { type StoredWidgetPlaces, storedWidgetPlacesSchema, widgetPlaceSchema } from './widget-places.schema';

const nothing: StoredWidgetPlaces = { version: 1, places: {} };
const revision = (content: WidgetPlaceContent | undefined) => revisionOf(content ?? null);

/** Which widgets each person has put where. */
@Injectable()
export class WidgetPlacesService {
  private readonly writes = new KeyedQueue<number>();

  constructor(
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  private file(userId: number) {
    return path.join(this.config.get('directories').dataDir, 'state', 'widgets', 'places', `${userId}.json`);
  }

  private async load(userId: number): Promise<StoredWidgetPlaces> {
    const found = await readPrivateFile(this.file(userId), { maximum: 256 * 1024 }).catch(absent);
    if (!found) return nothing;
    try {
      return storedWidgetPlacesSchema.assert(JSON.parse(found.bytes.toString()));
    } catch (error) {
      // Home has to open even then. The next change writes a good file again.
      this.logger.error(`The widgets of account ${userId} could not be read`, error);
      return nothing;
    }
  }

  async read(userId: number): Promise<WidgetPlaces> {
    const { places } = await this.writes.run(userId, () => this.load(userId));
    return { places, revisions: Object.fromEntries(widgetPlaces.map((name) => [name, revision(places[name])])) as WidgetPlaces['revisions'] };
  }

  /** For a settings backup. */
  stored(userId: number) {
    return this.writes.run(userId, () => this.load(userId));
  }

  encode(places: StoredWidgetPlaces['places']) {
    return Buffer.from(JSON.stringify({ version: 1, places } satisfies StoredWidgetPlaces));
  }

  /** `loaded` is the revision this change began with. */
  async save(
    userId: number,
    place: string,
    content: unknown,
    loaded?: string,
    saved?: (before: WidgetPlaceContent, after: WidgetPlaceContent) => Promise<unknown>,
  ) {
    const known = widgetPlaces.find((name): name is WidgetPlace => name === place);
    if (!known) throw new NotFoundException('Orbis has no such place for widgets.');
    const value = widgetPlaceSchema(content);
    if (value instanceof type.errors) throw new BadRequestException('These widgets could not be saved. Reload the page and try again.');
    if (value.widgets.some(({ size }) => !placeSizes[known].includes(size))) throw new BadRequestException('This size does not fit there.');
    await this.writes.run(userId, async () => {
      const { places } = await this.load(userId);
      // The same content again is no conflict: the answer to the first time may have been lost.
      if (revision(value) === revision(places[known])) return;
      if (!/^"?[a-f0-9]{32}"?$/.test(loaded?.trim() ?? ''))
        throw new HttpException('These widgets could not be saved, because it is not known what they were before. Reload the page.', 428);
      requireRevision(loaded, revision(places[known]));
      const file = this.file(userId);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writePrivateFile(file, this.encode({ ...places, [known]: value }));
      await saved?.(places[known] ?? { widgets: [] }, value);
    });
    return { content: value, revision: revision(value) };
  }
}
