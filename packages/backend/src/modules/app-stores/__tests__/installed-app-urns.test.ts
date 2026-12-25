import { drizzle } from 'drizzle-orm/node-postgres';
import type { Client } from 'pg';
import { expect, it } from 'vitest';
import * as schema from '@/core/database/drizzle/schema';
import { AppStoreRepository } from '../app-store.repository';

it('does not count an app whose first installation still runs', async () => {
  const rows = [
    { name: 'photos', store: 'runtipi', status: 'installing' },
    { name: 'notes', store: 'umbrel', status: 'stopped' },
  ];
  const client = {
    query: async ({ text }: { text: string }, [status]: unknown[]) => {
      expect(text).toContain('"app"."status" <> $1');
      return { rows: rows.filter((row) => row.status !== status).map(({ name, store }) => [name, store]) };
    },
  } as unknown as Client;
  const repository = new AppStoreRepository({ db: drizzle({ client, schema }) } as never, {} as never);
  expect(await repository.getInstalledAppUrns()).toEqual(['notes:umbrel']);
});
