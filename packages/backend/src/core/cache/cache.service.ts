import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { Injectable } from '@nestjs/common';

export const ONE_DAY_IN_SECONDS = 60 * 60 * 24;

const statementCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

function prepareCached(db: DatabaseSync, sql: string): StatementSync {
  let map = statementCache.get(db);
  if (!map) {
    map = new Map();
    statementCache.set(db, map);
  }
  let stmt = map.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    map.set(sql, stmt);
  }
  return stmt;
}

@Injectable()
export class CacheService {
  private db: DatabaseSync;
  private sweepAfter?: number;
  private writesUntilSweep?: number;

  constructor() {
    this.db = new DatabaseSync('/cache/cache.sqlite');
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;');
    this.db.exec('CREATE TABLE IF NOT EXISTS keyv (key TEXT PRIMARY KEY, value TEXT)');
  }

  private sweepExpired() {
    const start = this.sweepAfter ?? 0;
    const batch = prepareCached(
      this.db,
      'SELECT max(rowid) AS last, count(*) AS size FROM (SELECT rowid FROM keyv WHERE rowid > ? ORDER BY rowid LIMIT 32)',
    ).get(start);
    if (batch?.last != null) {
      prepareCached(
        this.db,
        `DELETE FROM keyv WHERE rowid > ? AND rowid <= ? AND
          CASE WHEN json_valid(value) THEN
            json_type(value, '$.expiration') IN ('integer', 'real') AND json_extract(value, '$.expiration') < ?
          END`,
      ).run(start, batch.last, Date.now());
    }
    this.sweepAfter = batch?.size === 32 ? Number(batch.last) : 0;
  }

  public set(key: string, value: string, expiration = ONE_DAY_IN_SECONDS) {
    if (!this.writesUntilSweep) {
      this.sweepExpired();
      this.writesUntilSweep = 16;
    }
    this.writesUntilSweep--;
    prepareCached(this.db, 'INSERT OR REPLACE INTO keyv (key, value) VALUES (?, ?)').run(
      key,
      JSON.stringify({ value, expiration: Math.max(Date.now() + expiration * 1000, expiration) }),
    );
  }

  public get(key: string) {
    const row = prepareCached(this.db, 'SELECT value FROM keyv WHERE key = ?').get(key) as { value: string } | undefined;

    if (!row) {
      return undefined;
    }

    const { value, expiration = 0 } = JSON.parse(row.value) as { value: string; expiration: number };
    if (expiration < Date.now()) {
      this.del(key);
      return undefined;
    }

    return value;
  }

  public del(key: string) {
    prepareCached(this.db, 'DELETE FROM keyv WHERE key = ?').run(key);
  }

  public async getByPrefix(prefix: string) {
    try {
      const rows = prepareCached(this.db, 'SELECT key, value FROM keyv WHERE key LIKE ?').all(`${prefix}%`) as { key: string; value: string }[];

      return rows.map((row) => {
        const record: unknown = JSON.parse(row.value);
        if (!record || typeof record !== 'object' || !('value' in record) || typeof record.value !== 'string') {
          throw new Error('Invalid cached session record');
        }
        return { key: row.key, val: record.value };
      });
    } catch {
      throw new Error('Could not read cached session records');
    }
  }

  /** Whoever is signed in stays signed in, here and in protected apps, and whoever is locked out stays locked out. */
  public clearExceptSessions() {
    prepareCached(
      this.db,
      `DELETE FROM keyv WHERE key NOT LIKE 'session:%' AND key NOT LIKE 'browser-session:%' AND key NOT LIKE 'forward-auth-%' AND key NOT LIKE 'totp%' AND key NOT LIKE 'sign-in-guard:%'`,
    ).run();
  }
}
