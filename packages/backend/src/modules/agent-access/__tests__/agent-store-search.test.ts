import { expect, it } from 'vitest';
import { agentTools } from '../agent-tools';

it('gives an AI app one result per app with the stores that offer it', async () => {
  const found = {
    data: [
      {
        urn: 'hoarder:runtipi',
        name: 'Hoarder',
        created_at: 0,
        sources: [
          { urn: 'hoarder:runtipi', store: 'Official' },
          { urn: 'karakeep:umbrel', store: 'Umbrel', refusal: 'Needs a device.' },
        ],
      },
    ],
    total: 1,
  };
  const context = { api: { get: async () => found } } as never;
  expect(await agentTools.search_apps?.run({ search: 'karakeep' }, context)).toEqual({
    apps: [
      {
        app: 'hoarder:runtipi',
        name: 'Hoarder',
        sources: [
          { app: 'hoarder:runtipi', store: 'Official' },
          { app: 'karakeep:umbrel', store: 'Umbrel', refusal: 'Needs a device.' },
        ],
      },
    ],
    total: 1,
    next: null,
  });
});
