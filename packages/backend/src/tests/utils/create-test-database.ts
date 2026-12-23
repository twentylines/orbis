import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { migrateDatabase } from '../../core/database/migrate-database';
import * as schema from '../../core/database/drizzle/schema';

export type TestDatabase = Awaited<ReturnType<typeof createTestDatabase>>;

const port = Number(process.env.ORBIS_TEST_DB_PORT ?? 5433);
const host = process.env.ORBIS_TEST_DB_HOST ?? 'localhost';

export const testDatabaseOptions = (database: string) => ({ user: 'postgres', host, database, password: 'postgres', port });

const getClient = () => new Client(testDatabaseOptions('postgres'));

export const createTestDatabase = async (testsuite: string) => {
  const client = getClient();
  await client.connect();

  await client.query(`DROP DATABASE IF EXISTS ${testsuite}`);
  await client.query(`CREATE DATABASE ${testsuite}`);

  await client.end();

  const drizzleClient = drizzle({ connection: testDatabaseOptions(testsuite), schema });

  const __dirname = path.dirname(fileURLToPath(import.meta.url));

  await migrateDatabase(drizzle({ client: drizzleClient.$client }), path.join(__dirname, '..', '..', 'core', 'database', 'drizzle'));

  return drizzleClient;
};

export const dropTestDatabase = async (testsuite: string) => {
  const client = getClient();
  await client.connect();

  await client.query(`DROP DATABASE IF EXISTS ${testsuite}`);

  await client.end();
};

export const cleanTestData = async (db: TestDatabase) => {
  await db.delete(schema.link);
  await db.delete(schema.app);
  await db.delete(schema.user);
  await db.delete(schema.appStore);
};
