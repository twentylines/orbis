import { expect, test } from 'bun:test';
import { createAppQueryClient } from '@/lib/query-client';
import type { ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import { essentialFrameworkComponents, frameworkComponentIds, silentFrameworkSounds } from '@runtipi/common/schemas/theme-framework-registry';
import { QueryObserver } from '@tanstack/react-query';
import { workspaceAppearanceOptions } from './framework-workspace-appearance';

const document: ThemeFrameworkDocument = {
  schema: 'orbis.theme-framework.v1',
  id: 'test-workspace',
  version: '1.0.0',
  name: 'Test workspace',
  settingsVersion: 1,
  requires: { api: 1, releases: ['1.0.0'] },
  supportsUiRevisions: [],
  components: frameworkComponentIds.map((id) => ({ id, variant: 'standard' })),
  tokens: {
    colours: {
      background: '#ffffff',
      surface: '#ffffff',
      ink: '#111111',
      muted: '#444444',
      accent: '#2255bb',
      danger: '#a01010',
      focus: '#2255bb',
    },
    typography: { family: 'system', baseSize: 16, scale: 1 },
    spacing: { unit: 4, gap: 16, inset: 16 },
    shape: { radius: 16, borderWidth: 1 },
    motion: { duration: 180, curve: 'standard' },
  },
  modes: [],
  tokenRules: [],
  tokenBindings: [],
  icons: [],
  assets: [],
  settings: [],
  conditions: [],
  customisation: { hostControls: 'always', sections: [], presets: [] },
  layouts: (['phone', 'tablet', 'desktop'] as const).map((viewport) => ({
    viewport,
    columns: viewport === 'phone' ? 1 : 4,
    nodes: essentialFrameworkComponents.map((component, order) => ({
      id: component,
      kind: 'core',
      component,
      slot:
        component === 'shell.navigation'
          ? 'shell.footer'
          : component === 'shell.session'
            ? 'shell.header'
            : component === 'settings.recovery'
              ? 'settings.header'
              : 'shell.overlay',
      parent: null,
      anchor: 'viewport.safe',
      order,
      placement: { kind: 'host' },
    })),
  })),
  sounds: silentFrameworkSounds(),
};
const applied = { revision: 1, mode: 'framework' as const, document, values: [] };

test('verified appearance survives temporary refresh failures and reconciles on retry', async () => {
  const client = createAppQueryClient();
  const session = new AbortController();
  const options = workspaceAppearanceOptions(7, session.signal);
  const observer = new QueryObserver(client, options);
  const fetch = globalThis.fetch;
  let response = () => Response.json(applied);
  let reads = 0;
  globalThis.fetch = Object.assign(
    async () => {
      reads++;
      return response();
    },
    { preconnect: fetch.preconnect },
  );
  try {
    const first = (await observer.refetch()).data;
    expect(first?.appearance).toEqual(applied);
    const stop = observer.subscribe(() => undefined);
    try {
      await client
        .getMutationCache()
        .build(client, { meta: { invalidates: false }, mutationFn: async () => true })
        .execute(undefined);
      expect(reads).toBe(1);
      for (const failure of [
        () => Response.json({}, { status: 503 }),
        () => Response.json({}, { status: 429 }),
        () => {
          throw new TypeError('network offline');
        },
      ]) {
        response = failure;
        const result = await observer.refetch();
        expect(result.isRefetchError).toBe(true);
        expect(result.data).toBe(first);
      }
      response = () => Response.json({ ...applied, revision: 2 });
      expect((await observer.refetch()).data?.appearance?.revision).toBe(2);
      expect(observer.getCurrentResult().error).toBeNull();
    } finally {
      stop();
    }
  } finally {
    client.clear();
    globalThis.fetch = fetch;
  }
});

test('a later offline refresh cannot restore an invalid, denied, or explicitly replaced theme', async () => {
  const client = createAppQueryClient();
  const observer = new QueryObserver(client, workspaceAppearanceOptions(7, new AbortController().signal));
  const fetch = globalThis.fetch;
  let response = () => Response.json(applied);
  globalThis.fetch = Object.assign(async () => response(), { preconnect: fetch.preconnect });
  try {
    for (const [refresh, mode] of [
      [() => new Response(null, { status: 401 }), undefined],
      [() => new Response(null, { status: 403 }), undefined],
      [() => new Response(null, { status: 404 }), undefined],
      [() => Response.json({ ...applied, document: {} }), undefined],
      [() => new Response('broken JSON'), undefined],
      [() => Response.json({ mode: 'default', revision: 2 }), 'default'],
      [() => Response.json({ mode: 'default', revision: 1, reason: 'compatibility' }), 'default'],
      [() => Response.json({ mode: 'inherit', revision: 2 }), 'inherit'],
    ] as const) {
      response = () => Response.json(applied);
      expect((await observer.refetch()).data?.appearance?.mode).toBe('framework');
      response = refresh;
      expect((await observer.refetch()).data?.appearance?.mode).toBe(mode);
      response = () => new Response(null, { status: 503 });
      expect((await observer.refetch()).data?.appearance?.mode).toBe(mode);
    }
  } finally {
    client.clear();
    globalThis.fetch = fetch;
  }
});

test('account changes and session renewal do not share cached appearance', async () => {
  const client = createAppQueryClient();
  const fetch = globalThis.fetch;
  const first = new AbortController();
  const second = new AbortController();
  const original = workspaceAppearanceOptions(7, first.signal);
  let response = () => Response.json(applied);
  globalThis.fetch = Object.assign(async () => response(), { preconnect: fetch.preconnect });
  try {
    expect((await client.fetchQuery(original)).appearance?.mode).toBe('framework');
    expect(client.getQueryData(workspaceAppearanceOptions(8, first.signal).queryKey)).toBeUndefined();
    first.abort();
    const renewed = workspaceAppearanceOptions(7, second.signal);
    expect(client.getQueryData(renewed.queryKey)).toBeUndefined();
    response = () => new Response(null, { status: 503 });
    await expect(client.fetchQuery(renewed)).rejects.toThrow('temporarily unavailable');
    expect(client.getQueryData(renewed.queryKey)).toBeUndefined();
  } finally {
    client.clear();
    globalThis.fetch = fetch;
  }
});
