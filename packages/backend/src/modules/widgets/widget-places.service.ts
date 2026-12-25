import fs from 'node:fs/promises';
import path from 'node:path';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { placeSizes, type WidgetPlace, type WidgetPlaceContent, widgetPlaces } from '@runtipi/common/schemas/widgets';
import { type } from 'arktype';
import { type StoredWidgetPlaces, storedWidgetPlacesSchema, widgetPlaceSchema } from './widget-places.schema';

const nothing: StoredWidgetPlaces = { version: 1, places: {} };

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

  async read(userId: number) {
    return this.writes.run(userId, async () => (await this.load(userId)).places);
  }

  async save(userId: number, place: string, content: unknown): Promise<WidgetPlaceContent> {
    const known = widgetPlaces.find((name): name is WidgetPlace => name === place);
    if (!known) throw new NotFoundException('Orbis has no such place for widgets.');
    const value = widgetPlaceSchema(content);
    if (value instanceof type.errors) throw new BadRequestException('These widgets could not be saved. Reload the page and try again.');
    if (value.widgets.some(({ size }) => !placeSizes[known].includes(size))) throw new BadRequestException('This size does not fit there.');
    await this.writes.run(userId, async () => {
      const { places } = await this.load(userId);
      const file = this.file(userId);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writePrivateFile(file, JSON.stringify({ version: 1, places: { ...places, [known]: value } }));
    });
    return value;
  }
}
