import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { acquireBackupMaintenance } from '@/common/backup-maintenance';
import type { LoggerService } from '@/core/logger/logger.service';
import { appEventSchema, appEventResultSchema } from '@/modules/queue/entities/app-events';
import type { EventPublisher } from '@/modules/queue/event.publisher';
import { PgQueueConnection } from '@/modules/queue/pg-queue';
import { Queue } from '@/modules/queue/queue.entity';
import { inspectCoreDatabaseStructure } from '@/modules/system-backups/time-machine-core-database';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { createTestDatabase, dropTestDatabase, testDatabaseOptions } from '../utils/create-test-database';

const database = `queue_${randomUUID().replaceAll('-', '')}`;
const options = testDatabaseOptions(database);
const db = new Client(options);
const name = 'app-events-queue';
const inspect = () => inspectCoreDatabaseStructure(db, AbortSignal.timeout(5000));
let a: PgQueueConnection;
let b: PgQueueConnection;
let legacy: Awaited<ReturnType<typeof inspect>>;

beforeAll(async () => {
  const migrated = await createTestDatabase(database);
  await migrated.$client.end();
  await db.connect();
  legacy = await inspect();
  a = new PgQueueConnection(options);
  await once(a, 'connection');
  b = new PgQueueConnection(options);
  await once(b, 'connection');
});

afterAll(async () => {
  await Promise.all([a?.close(), b?.close(), db.end()]);
  await dropTestDatabase(database);
});

it('preserves the legacy snapshot only for a known drained queue', async () => {
  expect(await inspect()).toEqual(legacy);
  try {
    await db.query("INSERT INTO orbis_queue_jobs (id,queue_name,payload,status) VALUES (gen_random_uuid(),'other','{}','pending')");
    await expect(inspect()).rejects.toMatchObject({ reason: 'changed' });
    await db.query("UPDATE orbis_queue_jobs SET status='processing'");
    await expect(inspect()).rejects.toMatchObject({ reason: 'changed' });
    await db.query("UPDATE orbis_queue_jobs SET status='completed'");
    expect(await inspect()).toEqual(legacy);
    await db.query('ALTER TABLE orbis_queue_jobs ADD COLUMN drift boolean');
    await expect(inspect()).rejects.toMatchObject({ reason: 'catalog' });
  } finally {
    await db.query('ALTER TABLE orbis_queue_jobs DROP COLUMN IF EXISTS drift; TRUNCATE orbis_queue_jobs');
  }
});

it('fences a stale owner and never replays a committed reply after a failed cleanup', async () => {
  const client = a.createRPCClient({ timeout: 5000 });
  const result = client.send({ routingKey: name }, { command: 'uninstall' });
  const first = await vi.waitUntil(() => a._claimNext(name));
  await db.query("UPDATE orbis_queue_jobs SET lease_expires_at=now()-interval '1 second'");
  const second = await b._claimNext(name);
  if (!first || !second) throw new Error('Expected two claims');
  expect(first.id).toBe(second.id);
  expect(await a._renewLease(first)).toBe(false);
  expect(await a._requeueJob(first)).toBe(false);
  expect(await a._failJob(first, 'stale')).toBe(false);
  expect(await a._completeJob(first, { success: true })).toBe(false);
  await db.query(`CREATE FUNCTION block_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'storage failure'; END $$;
    CREATE TRIGGER block_cleanup BEFORE DELETE ON orbis_queue_jobs FOR EACH ROW EXECUTE FUNCTION block_cleanup()`);
  try {
    expect(await b._completeJob(second, { success: false, message: 'current' })).toBe(true);
    await expect(result).resolves.toEqual({ body: { success: false, message: 'current' } });
    expect((await db.query('SELECT status FROM orbis_queue_jobs')).rows).toEqual([{ status: 'completed' }]);
    expect(await a._claimNext(name)).toBeNull();
  } finally {
    await client.close();
    await db.query('DROP TRIGGER block_cleanup ON orbis_queue_jobs; DROP FUNCTION block_cleanup(); TRUNCATE orbis_queue_jobs');
  }
});

it('never acknowledges a failed commit or delivers a late stale result', async () => {
  const client = a.createRPCClient({ timeout: 5000 });
  const result = client.send({ routingKey: name }, { command: 'uninstall' });
  const job = await vi.waitUntil(() => a._claimNext(name));
  if (!job) throw new Error('Expected pending claim');
  await db.query(`CREATE FUNCTION block_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'storage failure'; END $$;
    CREATE TRIGGER block_commit BEFORE UPDATE ON orbis_queue_jobs FOR EACH ROW WHEN (NEW.status='completed') EXECUTE FUNCTION block_commit()`);
  try {
    await expect(a._completeJob(job, { success: true })).rejects.toThrow('storage failure');
    expect(await a._failJob(job, 'could not commit')).toBe(true);
    await expect(result).resolves.toEqual({ body: { success: false, message: 'could not commit' } });
  } finally {
    await client.close();
    await db.query('DROP TRIGGER block_commit ON orbis_queue_jobs; DROP FUNCTION block_commit(); TRUNCATE orbis_queue_jobs');
  }
});

it('drains an admitted app action after JSONB reordered its keys', async () => {
  const queue = new Queue(
    a,
    a.createRPCClient({ timeout: 5000 }),
    mock<EventPublisher>(),
    name,
    1,
    appEventSchema,
    appEventResultSchema,
    mock<LoggerService>(),
  );
  const published = queue.publish({ command: 'start', appUrn: 'demo:test', requestId: randomUUID(), form: { skipPull: true, port: 8080 } });
  await vi.waitUntil(async () => (await db.query('SELECT 1 FROM orbis_queue_jobs')).rowCount === 1);
  const draining = acquireBackupMaintenance(AbortSignal.timeout(3000));
  queue.onEvent(async (_event, reply) => reply({ success: true, message: 'done' }));
  try {
    const release = await draining;
    release();
    await expect(published).resolves.toMatchObject({ success: true });
  } finally {
    await queue.closeConsumer();
    await queue.closeResources();
  }
});
