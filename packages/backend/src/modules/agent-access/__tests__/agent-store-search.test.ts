import { expect, it, vi } from 'vitest';
import { agentTools } from '../agent-tools';

it('gives an AI app one result per app with the stores that offer it', async () => {
  const found = {
    data: [
      {
        urn: 'hoarder:runtipi',
        name: 'Hoarder',
        created_at: 0,
        installed: true,
        sources: [
          { urn: 'hoarder:runtipi', store: 'Official', installed: true },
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
        installed: true,
        sources: [
          { app: 'hoarder:runtipi', store: 'Official', installed: true },
          { app: 'karakeep:umbrel', store: 'Umbrel', refusal: 'Needs a device.' },
        ],
      },
    ],
    total: 1,
    next: null,
  });
});

it('installs only new apps, from the store that was read', async () => {
  const post = vi.fn(async () => ({ requestId: 'task' }));
  const read = { app: null, info: { urn: 'hoarder:runtipi', form_fields: [] }, metadata: { repository: 'reviewed:main' } };
  const context = { api: { get: async () => read, post } } as never;
  const { repository } = (await agentTools.get_app?.run({ app: 'hoarder:runtipi' }, context)) as { repository: string };
  read.metadata.repository = 'replaced:main';
  expect(agentTools.install_app?.required).toContain('repository');
  await agentTools.install_app?.run({ app: 'hoarder:runtipi', repository, settings: { port: 8080 } }, context);
  expect(post).toHaveBeenCalledExactlyOnceWith(
    '/app-lifecycle/:urn/install',
    { urn: 'hoarder:runtipi' },
    { port: 8080 },
    {},
    { requireNew: 'true', repository: 'reviewed:main' },
  );
});
