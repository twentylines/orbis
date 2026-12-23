import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { ConfigurationService } from '../config/configuration.service';
import type { LoggerService } from '../logger/logger.service';
import { DatabaseService } from './database.service';

describe('DatabaseService PostgreSQL connection options', () => {
  let service: DatabaseService | undefined;

  afterEach(async () => {
    if (service) await (service.db as unknown as { $client: Pool }).$client.end();
    service = undefined;
  });

  it('preserves punctuation credentials, IPv6 host, database, port and timeout in a real pg Pool without connecting', () => {
    const database = {
      username: 'qa.user+orbis@example.invalid',
      password: 'synthetic @:/?#[]% & =+!$ value',
      database: 'orbis qa/db?one',
      host: '2001:db8::7',
      port: 55432,
    };
    const configuration = {
      get: vi.fn((key: string) => (key === 'database' ? database : {})),
    } as unknown as ConfigurationService;
    service = new DatabaseService(configuration, {} as LoggerService);

    const pool = (service.db as unknown as { $client: Pool }).$client;
    expect(pool.options).toMatchObject({
      user: database.username,
      password: database.password,
      database: database.database,
      host: database.host,
      port: database.port,
      connectionTimeoutMillis: 300_000,
    });
    expect(pool.totalCount).toBe(0);
    expect(pool.idleCount).toBe(0);
    expect(pool.waitingCount).toBe(0);
    expect(configuration.get).toHaveBeenCalledWith('database');
  });

  it('says once that the database went away, and again only after it was back', () => {
    const logger = { warn: vi.fn() };
    const database = { username: 'a', password: 'b', database: 'c', host: 'd', port: 1 };
    service = new DatabaseService({ get: () => database } as unknown as ConfigurationService, logger as unknown as LoggerService);
    const pool = (service.db as unknown as { $client: Pool }).$client;
    const lose = () => pool.emit('error', new Error('terminating connection'), {} as never);
    lose();
    lose();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith('The database closed its connections: terminating connection');
    pool.emit('connect', {} as never);
    lose();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
