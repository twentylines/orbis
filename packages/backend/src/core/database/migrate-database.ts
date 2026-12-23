import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

const RUNTIPI_4_13 = [1788381491829, 1792435767818, 1793454893603];

/**
 * Runtipi 4.13 created some of the same tables as Orbis under other migrations. Its database is taken back to the
 * last shared migration, with everything newer parked in the "runtipi" schema, so every Orbis database has one shape.
 */
const park = sql`
DO $park$
DECLARE link record;
BEGIN
  IF to_regclass('drizzle.__drizzle_migrations') IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = ${sql.raw(String(RUNTIPI_4_13[0]))}) THEN
    RETURN;
  END IF;
  CREATE SCHEMA IF NOT EXISTS runtipi;
  CREATE TABLE runtipi.app AS SELECT id, migrations_baselined AS baselined, to_jsonb(app) -> 'migration_recovery' AS recovery FROM public.app;
  ALTER TABLE public.app_migration SET SCHEMA runtipi;
  ALTER TABLE IF EXISTS public.app_restore_journal SET SCHEMA runtipi;
  ALTER TABLE IF EXISTS public.agent_credential SET SCHEMA runtipi;
  FOR link IN SELECT conrelid::regclass AS name, conname FROM pg_constraint WHERE contype = 'f' AND connamespace = 'runtipi'::regnamespace LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', link.name, link.conname);
  END LOOP;
  ALTER TABLE public.app DROP COLUMN migrations_baselined;
  ALTER TABLE public.app DROP COLUMN IF EXISTS migration_recovery;
  DELETE FROM drizzle.__drizzle_migrations WHERE created_at IN (${sql.raw(RUNTIPI_4_13.join(', '))});
END
$park$`;

const carryOver = sql`
DO $carry$
BEGIN
  IF to_regnamespace('runtipi') IS NOT NULL THEN
    CREATE TABLE IF NOT EXISTS runtipi.app_restore_journal (app_id integer PRIMARY KEY, directories jsonb NOT NULL, phase varchar NOT NULL);
  END IF;
  IF to_regclass('runtipi.app') IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO public.app_migration (app_id, migration_id)
    SELECT app_id, migration_id FROM runtipi.app_migration JOIN public.app ON app.id = app_id WHERE length(migration_id) <= 128
    ON CONFLICT DO NOTHING;
  UPDATE public.app SET migrations_baselined = true FROM runtipi.app AS old WHERE old.id = app.id AND old.baselined;
  ALTER TABLE runtipi.app RENAME TO app_recovery;
END
$carry$`;

export const migrateDatabase = async (db: NodePgDatabase<Record<string, unknown>>, migrationsFolder: string) => {
  await db.execute(park);
  await migrate(db, { migrationsFolder });
  await db.execute(carryOver);
};
