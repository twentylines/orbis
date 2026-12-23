import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, user } from '@/core/database/drizzle/schema';
import type { ArchiveService } from '@/core/archive/archive.service';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { BackupManager } from '@/modules/backups/backup.manager';
import type { AppUrn } from '@runtipi/common/types';
import { mock } from 'vitest-mock-extended';
import { migrateDatabase } from '@/core/database/migrate-database';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createTestDatabase, dropTestDatabase, type TestDatabase } from '../utils/create-test-database';

vi.unmock('node:fs');
vi.unmock('fs');

const suffix = randomUUID().replaceAll('-', '');
const folder = path.join(import.meta.dirname, '../../core/database/drizzle');
const fixtures = path.join(import.meta.dirname, '../fixtures/runtipi-4.13');
const stamps = [1788381491829, 1792435767818, 1793454893603];
let db: TestDatabase;
let clean: TestDatabase;

const shape = async (database: TestDatabase) => {
  const columns = await database.execute(
    sql`SELECT table_name, column_name, data_type, character_maximum_length, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`,
  );
  const constraints = await database.execute(
    sql`SELECT conrelid::regclass::text AS name, conname, pg_get_constraintdef(oid) AS rule FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
  );
  const history = await database.execute(sql`SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at`);
  return { columns: columns.rows, constraints: constraints.rows, history: history.rows };
};

const runtipiDatabase = async (name: string) => {
  const db = await createTestDatabase(name);
  await db.execute(sql`DROP TABLE app_migration, app_migration_commit, orbis_reset_receipt`);
  await db.execute(sql`ALTER TABLE app DROP COLUMN migrations_baselined`);
  await db.execute(sql`DELETE FROM drizzle.__drizzle_migrations WHERE created_at > 1772133459465`);
  for (const [index, name] of fs.readdirSync(fixtures).sort().entries()) {
    await db.execute(sql.raw(fs.readFileSync(path.join(fixtures, name), 'utf8')));
    await db.execute(sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (${name}, ${stamps[index]})`);
  }
  return db;
};

beforeAll(async () => {
  clean = await createTestDatabase(`takeover_clean_${suffix}`);
  db = await runtipiDatabase(`takeover_${suffix}`);
});

afterAll(async () => {
  await db.$client.end();
  await clean.$client.end();
  await dropTestDatabase(`takeover_${suffix}`);
  await dropTestDatabase(`takeover_clean_${suffix}`);
});

test('a Runtipi 4.13 database ends up exactly like a new Orbis one, with its data', async () => {
  await db.execute(sql`INSERT INTO "user" (username, password) VALUES ('owner', 'secret')`);
  await db.execute(sql`INSERT INTO app (app_name, app_store_slug, config, migrations_baselined) VALUES ('demo', 'store', '{"kept":true}', true)`);
  await db.execute(sql`INSERT INTO app_migration SELECT id, '001-initial' FROM app`);
  await db.execute(sql`INSERT INTO agent_credential SELECT 'one', id, 'agent', 'hash', 'print', 1, 2 FROM "user"`);

  await migrateDatabase(drizzle({ client: db.$client }), folder);

  expect(await shape(db)).toEqual(await shape(clean));
  expect(await db.select({ name: user.username }).from(user)).toEqual([{ name: 'owner' }]);
  expect(await db.select({ config: app.config, baselined: app.migrationsBaselined }).from(app)).toEqual([
    { config: { kept: true }, baselined: true },
  ]);
  expect((await db.execute(sql`SELECT migration_id FROM app_migration`)).rows).toEqual([{ migration_id: '001-initial' }]);
  expect((await db.execute(sql`SELECT id FROM runtipi.agent_credential`)).rows).toEqual([{ id: 'one' }]);

  await db.delete(app);
  await db.delete(user);
  await migrateDatabase(drizzle({ client: db.$client }), folder);
  expect(await shape(db)).toEqual(await shape(clean));
});

test('restores and updates that Runtipi 4.13 left unfinished are completed or keep only their own app held', async () => {
  const name = `takeover_unfinished_${suffix}`;
  const old = await runtipiDatabase(name);
  const root = await fs.promises.mkdtemp(path.join(await fs.promises.realpath(os.tmpdir()), 'orbis-takeover-'));
  const ledger = JSON.stringify({ initialized: false, migrationIds: [] });
  const paths = (app: string) => ['app-data', 'data/apps', 'data/user-config'].map((base) => path.join(root, base, 'store', app));
  const write = async (directory: string, content: string) => {
    await fs.promises.mkdir(directory, { recursive: true });
    await fs.promises.writeFile(path.join(directory, 'file'), content);
  };
  const read = (directory: string) => fs.promises.readFile(path.join(directory, 'file'), 'utf8').catch(() => null);
  const leftovers = async (app: string) =>
    (await Promise.all(paths(app).map((directory) => fs.promises.readdir(path.dirname(directory)))))
      .flat()
      .filter((file) => file.startsWith(`.${app}.`));
  const install = async (app: string) => {
    const { rows } = await old.execute(
      sql`INSERT INTO app (app_name, app_store_slug, status, config) VALUES (${app}, 'store', 'stopped', '{}') RETURNING id`,
    );
    return Number(rows[0]?.id);
  };
  const journal = async (app: string, phase: string, existed = [true, true, true]) => {
    const directories = paths(app).map((destination, index) => {
      const staged = path.join(path.dirname(destination), `.${app}.restore-Ab3dE${index}`);
      return { destination, staged, original: `${staged}.previous`, destinationExisted: existed[index] };
    });
    await old.execute(
      sql`INSERT INTO app_restore_journal VALUES (${await install(app)}, ${ledger}, ${ledger}, ${JSON.stringify(directories)}, ${phase})`,
    );
    return directories;
  };
  try {
    // Two of three directories were already swapped, one of which did not exist before.
    const [data, files, config] = await journal('halfway', 'prepared', [true, true, false]);
    if (!data || !files || !config) throw new Error('Missing directories');
    await write(data.destination, 'restored');
    await write(data.original, 'before');
    await write(files.original, 'before');
    await write(files.staged, 'restored');
    await write(config.destination, 'restored');
    const [conflict] = await journal('conflict', 'prepared');
    if (!conflict) throw new Error('Missing directories');
    for (const directory of paths('conflict')) await write(directory, 'unclear');
    for (const directory of [conflict.staged, conflict.original]) await write(directory, 'unclear');
    const committed = await journal('committed', 'committed');
    for (const { destination, original } of committed) {
      await write(destination, 'restored');
      await write(original, 'before');
    }
    const foreign = await journal('foreign', 'prepared');
    await write(path.join(root, 'elsewhere'), 'untouched');
    await old.execute(
      sql`UPDATE app_restore_journal SET directories = jsonb_set(directories, '{0,destination}', ${JSON.stringify(path.join(root, 'elsewhere'))}::jsonb) WHERE directories->0->>'destination' = ${foreign[0]?.destination}`,
    );
    const updating = await install('updating');
    const recovery = JSON.stringify({ backupFilename: 'before.tar.gz', migrationIds: ['002-split'] });
    await old.execute(sql`UPDATE app SET migration_recovery = ${recovery} WHERE id = ${updating}`);
    await install('healthy');

    await migrateDatabase(drizzle({ client: old.$client }), folder);

    const repository = new AppsRepository(old as never);
    const appFiles = mock<AppFilesManager>();
    appFiles.getAppPaths.mockImplementation((urn) => {
      const [appDataDir = '', appInstalledDir = ''] = paths(urn.split(':')[0] ?? '');
      return { appDataDir, appInstalledDir } as never;
    });
    appFiles.getInstalledAppInfo.mockResolvedValue({ tipi_version: 3 } as never);
    const settings = mock<ConfigurationService>();
    settings.get.mockReturnValue({ dataDir: path.join(root, 'data') } as never);
    const filesystem = mock<FilesystemService>();
    filesystem.getSafeFilePath.mockImplementation((file) => file);
    const backups = new BackupManager(mock<ArchiveService>(), mock<LoggerService>(), settings, filesystem, appFiles, repository);
    const urn = (app: string) => `${app}:store` as AppUrn;

    await backups.removeRuntipiLeftovers();
    expect(await Promise.all(paths('committed').map(read))).toEqual(['restored', 'restored', 'restored']);
    expect(await leftovers('committed')).toEqual([]);
    expect(await backups.getRuntipiRecoveries()).toHaveLength(4);
    for (const app of ['healthy', 'committed']) expect(await backups.hasPendingRestore(urn(app))).toBe(false);

    await backups.recoverRestore(urn('halfway'));
    expect(await Promise.all(paths('halfway').map(read))).toEqual(['before', 'before', null]);
    expect(await leftovers('halfway')).toEqual([]);
    expect(await backups.hasPendingRestore(urn('halfway'))).toBe(false);
    expect(await repository.getAppByUrn(urn('halfway'))).toMatchObject({ status: 'stopped', version: 3 });

    await expect(backups.recoverRestore(urn('conflict'))).rejects.toThrow('unclear which copy');
    expect([await read(conflict.destination), await read(conflict.staged), await read(conflict.original)]).toEqual(['unclear', 'unclear', 'unclear']);
    await expect(backups.recoverRestore(urn('foreign'))).rejects.toThrow('other directories');
    expect(await read(path.join(root, 'elsewhere'))).toBe('untouched');

    await expect(backups.recoverRestore(urn('updating'))).rejects.toThrow(
      'Runtipi was interrupted while updating this app (002-split). Its backup before.tar.gz could not be restored (The backup file does not exist). Restore another',
    );
    expect(await backups.hasPendingRestore(urn('updating'))).toBe(true);
    await backups.recoverRestore(urn('updating'), true);
    expect(await backups.hasPendingRestore(urn('updating'))).toBe(true);
    // A finished restore of any backup records its ledger, which ends the update.
    await repository.replaceMigrationLedger(updating, { baselined: false, migrationIds: [] });
    expect(await backups.hasPendingRestore(urn('updating'))).toBe(false);

    await old.execute(sql`UPDATE runtipi.app_recovery SET recovery = '{"backupFilename":7}' WHERE id = ${updating}`);
    await expect(backups.recoverRestore(urn('updating'))).rejects.toThrow('unreadable');
    expect(await backups.hasPendingRestore(urn('healthy'))).toBe(false);
    for (const app of ['conflict', 'foreign', 'updating']) {
      const installed = await repository.getAppByUrn(urn(app));
      if (installed) await repository.deleteAppById(installed.id);
    }
    expect(await backups.getRuntipiRecoveries()).toEqual([]);
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
    await old.$client.end();
    await dropTestDatabase(name);
  }
});
