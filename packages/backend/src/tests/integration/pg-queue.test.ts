import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { acquireBackupMaintenance } from '@/common/backup-maintenance';
import type { LoggerService } from '@/core/logger/logger.service';
import { appEventSchema, appEventResultSchema } from '@/modules/queue/entities/app-events';
import { PgQueueConnection } from '@/modules/queue/pg-queue';
import { Queue } from '@/modules/queue/queue.entity';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { createTestDatabase, dropTestDatabase, testDatabaseOptions } from '../utils/create-test-database';

const database = `queue_${randomUUID().replaceAll('-', '')}`;
const options = testDatabaseOptions(database);
const db = new Client(options);
const name = 'app-events-queue';
let a: PgQueueConnection;
let b: PgQueueConnection;

beforeAll(async () => {
  const migrated = await createTestDatabase(database);
  await migrated.$client.end();
  await db.connect();
  a = new PgQueueConnection(options);
  await once(a, 'connection');
  b = new PgQueueConnection(options);
  await once(b, 'connection');
});

afterAll(async () => {
  await Promise.all([a?.close(), b?.close(), db.end()]);
  await dropTestDatabase(database);
});

it('fences a stale owner and never replays a committed reply after a failed cleanup', async () => {
  const result = a.request(name, { command: 'uninstall' }, { timeout: 5000 });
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
    await db.query('DROP TRIGGER block_cleanup ON orbis_queue_jobs; DROP FUNCTION block_cleanup(); TRUNCATE orbis_queue_jobs');
  }
});

it('never acknowledges a failed commit or delivers a late stale result', async () => {
  const result = a.request(name, { command: 'uninstall' }, { timeout: 5000 });
  const job = await vi.waitUntil(() => a._claimNext(name));
  if (!job) throw new Error('Expected pending claim');
  await db.query(`CREATE FUNCTION block_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'storage failure'; END $$;
    CREATE TRIGGER block_commit BEFORE UPDATE ON orbis_queue_jobs FOR EACH ROW WHEN (NEW.status='completed') EXECUTE FUNCTION block_commit()`);
  try {
    await expect(a._completeJob(job, { success: true })).rejects.toThrow('storage failure');
    expect(await a._failJob(job, 'could not commit')).toBe(true);
    await expect(result).resolves.toEqual({ body: { success: false, message: 'could not commit' } });
  } finally {
    await db.query('DROP TRIGGER block_commit ON orbis_queue_jobs; DROP FUNCTION block_commit(); TRUNCATE orbis_queue_jobs');
  }
});

it('drains an admitted app action after JSONB reordered its keys', async () => {
  const queue = new Queue(a, name, 1, appEventSchema, appEventResultSchema, mock<LoggerService>());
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
  }
});

it('holds the work of an earlier process until it is started, and gives the next attempt what the last one saved', async () => {
  const [waiting, begun] = [randomUUID(), randomUUID()];
  const insert = `INSERT INTO orbis_queue_jobs (id, queue_name, payload, status, attempts, locked_by, lease_expires_at)
    VALUES ($1, $2, $3, $4, $5, 'gone', now() + interval '1 minute')`;
  await db.query(insert, [randomUUID(), name, { requestId: waiting }, 'pending', 0]);
  await db.query(insert, [randomUUID(), name, { requestId: begun }, 'pending', 0]);
  await db.query(insert, [randomUUID(), name, { requestId: randomUUID() }, 'completed', 1]);
  expect(await a.unfinishedRequests(name)).toEqual(new Set([waiting, begun]));

  const deliveries: { id: string; redelivered: boolean; checkpoint: unknown }[] = [];
  const consumer = a.createConsumer({ queue: name, held: true }, async ({ body, redelivered, checkpoint, saveCheckpoint }, reply) => {
    const id = (body as { requestId: string }).requestId;
    deliveries.push({ id, redelivered, checkpoint });
    if (id === begun && !redelivered) {
      await saveCheckpoint?.('erasing');
      await db.query("UPDATE orbis_queue_jobs SET lease_expires_at = now() - interval '1 second' WHERE payload->>'requestId' = $1", [begun]);
      await expect(saveCheckpoint?.('replaced')).rejects.toThrow('ownership');
      throw new Error('This process is gone');
    }
    await reply({ success: true, message: 'done' });
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(deliveries).toEqual([]);
    consumer.start();
    await vi.waitFor(() => expect(deliveries).toHaveLength(3), { timeout: 10_000 });
    expect(deliveries).toEqual(
      expect.arrayContaining([
        { id: waiting, redelivered: false, checkpoint: undefined },
        { id: begun, redelivered: true, checkpoint: 'erasing' },
      ]),
    );
    await vi.waitFor(async () => expect(await a.unfinishedRequests(name)).toEqual(new Set()));
  } finally {
    await consumer.close();
    await db.query('TRUNCATE orbis_queue_jobs');
  }
});

it('leaves a claim that never began as it was, and tells the next worker about one that did', async () => {
  const command = { requestId: randomUUID(), command: 'start' };
  const result = a.request(name, command, { timeout: 5000 });
  const expire = () => db.query("UPDATE orbis_queue_jobs SET lease_expires_at = now() - interval '1 second'");
  const attempts = async () => (await db.query('SELECT attempts FROM orbis_queue_jobs')).rows;
  const waited = await vi.waitUntil(() => a._claimNext(name, true));
  if (!waited) throw new Error('Expected a claim');
  await expire();
  await expect(a._beginJob(waited)).rejects.toMatchObject({ code: 'STALE_CLAIM' });
  const returned = await b._claimNext(name, true);
  if (!returned) throw new Error('Expected a claim');
  expect(await b._requeueJob(returned, true)).toBe(true);
  expect(await attempts()).toEqual([{ attempts: 0 }]);
  const begun = await b._claimNext(name, true);
  if (!begun) throw new Error('Expected a claim');
  await b._beginJob(begun);
  await expire();
  const delivered: boolean[] = [];
  const consumer = a.createConsumer({ queue: name, begins: true }, async ({ redelivered, begin }, reply) => {
    delivered.push(redelivered);
    await begin?.();
    expect(await attempts()).toEqual([{ attempts: 2 }]);
    await reply({ success: true, message: 'done' });
  });
  try {
    await expect(result).resolves.toMatchObject({ body: { success: true } });
    expect(delivered).toEqual([true]);
  } finally {
    await consumer.close();
    await db.query('TRUNCATE orbis_queue_jobs');
  }
});
