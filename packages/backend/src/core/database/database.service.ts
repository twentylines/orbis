import path from 'node:path';
import { Injectable } from '@nestjs/common';
import { type NodePgDatabase, drizzle } from 'drizzle-orm/node-postgres';
import { ConfigurationService } from '../config/configuration.service';
import { LoggerService } from '../logger/logger.service';
import * as schema from './drizzle/schema';
import { migrateDatabase } from './migrate-database';

@Injectable()
export class DatabaseService {
  public db: NodePgDatabase<typeof schema>;

  constructor(
    private configurationService: ConfigurationService,
    private logger: LoggerService,
  ) {
    const { username, port, database, host, password } = this.configurationService.get('database');
    const db = drizzle({
      connection: { host, port, user: username, password, database, max: 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 300_000 },
      schema,
    });
    // Without a listener, every connection that ends with the database is an uncaught exception.
    let lost = false;
    db.$client.on('connect', () => {
      lost = false;
    });
    db.$client.on('error', (error) => {
      if (!lost) this.logger.warn(`The database closed its connections: ${error.message}`);
      lost = true;
    });
    this.db = db;
  }

  private getMigrationsPath(): string {
    const { appDir } = this.configurationService.get('directories');
    return path.join(appDir, 'assets', 'migrations');
  }

  migrate = async () => {
    try {
      this.logger.debug('Starting database migration...');
      await migrateDatabase(this.db, this.getMigrationsPath());
      this.logger.debug('Database migration complete.');
    } catch (error) {
      this.logger.error('Error migrating database:', error);
      throw error;
    }
  };
}
