import * as schema from '@/core/database/drizzle/schema';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Client } from 'pg';
import { expect, it } from 'vitest';
import { AppsRepository } from '../apps.repository';

it('reads every installed name for Docker inventory without settings or store records', async () => {
  const queries: string[] = [];
  const client = {
    query: async ({ text }: { text: string }) => {
      queries.push(text);
      return {
        rows: [
          ['notes', 'local'],
          ['notes', 'community'],
        ],
      };
    },
  } as unknown as Client;
  const apps = new AppsRepository(drizzle({ client, schema }));
  expect(await apps.getApps('names')).toEqual([
    { appName: 'notes', appStoreSlug: 'local' },
    { appName: 'notes', appStoreSlug: 'community' },
  ]);
  expect(queries).toEqual(['select "app_name", "app_store_slug" from "app" order by "app"."app_name" asc']);
});
