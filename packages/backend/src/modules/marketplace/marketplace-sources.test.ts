import { describe, expect, it, vi } from 'vitest';
import { castAppUrn } from '@/common/helpers/app-helpers';
import { SearchAppsDto } from './dto/marketplace.dto';
import { MarketplaceService } from './marketplace.service';

const app = (id: string, store: string, name: string, more: Record<string, unknown> = {}) => ({
  id,
  urn: `${id}:${store}`,
  name,
  short_desc: `${name} text`,
  categories: ['utilities'],
  deprecated: false,
  available: true,
  created_at: 0,
  author: 'Maker',
  version: '1',
  supported_architectures: ['amd64'],
  ...more,
});
const umbrel = (id: string, name: string, reasons: string[] = [], more: Record<string, unknown> = {}) =>
  app(id, 'umbrel', name, {
    catalog_format: 'umbrel',
    available: !reasons.length,
    compatibility: { supported: !reasons.length, reasons, requires_auth: false },
    ...more,
  });

async function store(apps: ReturnType<typeof app>[], installed: string[] = [], names: Record<string, string> = {}) {
  const slugs = ['umbrel', 'zeta', 'runtipi'];
  const service = new MarketplaceService(
    { getConfig: () => ({ architecture: 'amd64', version: '4.10.1' }) } as never,
    {} as never,
    { debug: vi.fn() } as never,
    {
      getCatalogueRevision: () => 0,
      getInstalledAppUrns: async () => installed,
      getAllAppStores: async () => slugs.map((slug) => ({ slug, name: names[slug] ?? `${slug} store`, enabled: true })),
    } as never,
  );
  await service.initialize({ refreshRepositories: false });
  const byUrn = new Map(apps.map((entry) => [entry.urn, entry]));
  vi.spyOn(service, 'getAvailableAppUrns').mockResolvedValue([...byUrn.keys()] as never);
  for (const manager of (service as unknown as { stores: Map<string, { getAppInfoFromAppStore: unknown }> }).stores.values()) {
    manager.getAppInfoFromAppStore = async (urn: string) => byUrn.get(urn);
  }
  return service;
}
const sourcesOf = (service: MarketplaceService, urn: string) => service.getAppSources(castAppUrn(urn));
const urns = async (service: MarketplaceService, params: Parameters<MarketplaceService['searchApps']>[0] = {}) => {
  const result = await service.searchApps(params);
  expect(SearchAppsDto.parseUnknown(result).total).toBe(result.total);
  return result.data.map(({ urn }) => urn);
};

describe('one result per app', () => {
  const adguard = app('adguard', 'runtipi', 'Adguard');
  const adguardHome = umbrel('adguard-home', 'AdGuard Home');

  it('finds DNS blockers by their purpose and ranks the server ahead of its sync tool', async () => {
    const service = await store([adguard, app('adguardhome-sync', 'runtipi', 'AdGuard Home Sync'), app('pihole', 'runtipi', 'Pi-hole')]);
    expect((await urns(service, { search: 'AdGuard Home' }))[0]).toBe('adguard:runtipi');
    for (const search of ['adblock dns', 'DNS ad blocker']) expect(await urns(service, { search })).toEqual(['adguard:runtipi', 'pihole:runtipi']);
  });

  it('shows an app once while browsing, searching, in its category and in the counts', async () => {
    const service = await store([adguard, adguardHome, app('immich', 'runtipi', 'Immich'), umbrel('immich', 'Immich')]);
    for (const params of [{}, { category: 'utilities' }]) {
      const result = await service.searchApps(params);
      expect(result.data.map(({ urn }) => urn)).toEqual(['adguard:runtipi', 'immich:runtipi']);
      expect(result.total).toBe(2);
    }
    const [result] = (await service.searchApps({ search: 'adguard' })).data;
    expect(result?.sources).toEqual([
      { urn: 'adguard:runtipi', store: 'runtipi store' },
      { urn: 'adguard-home:umbrel', store: 'umbrel store' },
    ]);
    expect(result).not.toHaveProperty('store');
  });

  it('finds the app by the name and id of every source', async () => {
    const service = await store([app('hoarder', 'runtipi', 'Hoarder'), umbrel('karakeep', 'Karakeep')]);
    for (const search of ['hoarder', 'karakeep']) expect(await urns(service, { search })).toEqual(['hoarder:runtipi']);
  });

  it('prefers the installed source, then one that can be installed, then Runtipi’s own format in the order of the stores', async () => {
    const refused = { ...adguard, supported_architectures: ['arm64'] };
    expect(await urns(await store([adguard, adguardHome], ['adguard-home:umbrel']))).toEqual(['adguard-home:umbrel']);
    expect(await urns(await store([refused, adguardHome]))).toEqual(['adguard-home:umbrel']);
    expect(await urns(await store([{ ...adguard, min_tipi_version: '9.0.0' }, adguardHome] as never))).toEqual(['adguard-home:umbrel']);
    const lastResort = await store([{ ...adguard, deprecated: true }, umbrel('adguard-home', 'AdGuard Home', ['No.'])]);
    expect(await urns(lastResort, { search: 'adguard' })).toEqual(['adguard-home:umbrel']);
    expect(await urns(await store([adguardHome, adguard, app('adguard', 'zeta', 'Adguard')]))).toEqual(['adguard:zeta']);
  });

  it('keeps the place of an app when another source of it is installed', async () => {
    const apps = [app('hoarder', 'runtipi', 'Hoarder'), umbrel('karakeep', 'Karakeep'), app('immich', 'runtipi', 'Immich')];
    expect(await urns(await store(apps))).toEqual(['hoarder:runtipi', 'immich:runtipi']);
    expect(await urns(await store(apps, ['karakeep:umbrel']))).toEqual(['karakeep:umbrel', 'immich:runtipi']);
  });

  it('pages through every app once, also when an installation changes the shown source in between', async () => {
    const apps = ['a', 'b', 'c', 'd', 'e'].flatMap((id) => [app(id, 'runtipi', `App ${id}`), umbrel(id, `App ${id}`)]);
    const installed: string[] = [];
    const service = await store(apps, installed);
    const first = await service.searchApps({ pageSize: 2 });
    expect([first.total, first.nextCursor]).toEqual([5, 'c:runtipi']);
    installed.push('c:umbrel');
    const second = await service.searchApps({ pageSize: 2, cursor: first.nextCursor });
    expect(second.data.map(({ urn }) => urn)).toEqual(['c:umbrel', 'd:runtipi']);
    expect(await urns(service, { pageSize: 2, cursor: second.nextCursor })).toEqual(['e:runtipi']);
    expect(await service.searchApps({ cursor: 'gone:runtipi' })).toMatchObject({ data: [], nextCursor: null });
  });

  it('shows everything of one store when that store is looked at alone', async () => {
    const service = await store([adguard, adguardHome, umbrel('immich', 'Immich')], ['adguard:runtipi']);
    expect(await urns(service, { storeId: 'umbrel' })).toEqual(['adguard-home:umbrel', 'immich:umbrel']);
    expect(await urns(service, { storeId: 'runtipi' })).toEqual(['adguard:runtipi']);
  });

  it('leads to one of two installed copies and keeps the other one reachable', async () => {
    const service = await store([adguard, adguardHome], ['adguard-home:umbrel', 'adguard:runtipi']);
    expect(await urns(service)).toEqual(['adguard:runtipi']);
    for (const urn of ['adguard:runtipi', 'adguard-home:umbrel']) {
      expect((await sourcesOf(service, urn)).map((source) => [source.urn, source.installed])).toEqual([
        ['adguard:runtipi', true],
        ['adguard-home:umbrel', true],
      ]);
    }
  });

  it('lists a source that cannot be installed last, with its reason', async () => {
    const refusals = async (...apps: ReturnType<typeof app>[]) =>
      (await sourcesOf(await store(apps), 'adguard:runtipi')).map((source) => [source.urn, source.refusal]);
    expect(await refusals(adguard, umbrel('adguard-home', 'AdGuard Home', ['It needs a device.', 'It needs Bitcoin.']))).toEqual([
      ['adguard:runtipi', undefined],
      ['adguard-home:umbrel', 'It needs a device. And 1 more reason.'],
    ]);
    expect(await refusals({ ...adguard, supported_architectures: ['arm64'] }, adguardHome)).toEqual([
      ['adguard-home:umbrel', undefined],
      ['adguard:runtipi', 'Does not run on this server’s processor (amd64).'],
    ]);
    expect(await sourcesOf(await store([adguard]), 'unknown:runtipi')).toEqual([]);
  });

  it('names the store only on apps that look the same but may not be', async () => {
    const apps = [
      app('board', 'runtipi', 'Board', { source: 'https://github.com/alice/kanban', author: 'Alice' }),
      umbrel('board', 'Board', [], { source: 'https://github.com/bob/whiteboard', author: 'Bob' }),
      adguard,
    ];
    const { data } = await (await store(apps)).searchApps({});
    expect(data.map(({ urn, store: name }) => [urn, name])).toEqual([
      ['adguard:runtipi', undefined],
      ['board:runtipi', 'runtipi store'],
      ['board:umbrel', 'umbrel store'],
    ]);
  });

  it('blocks only the app whose minimum version cannot be read', async () => {
    for (const min_tipi_version of ['4.5', 'latest', '9.0.0']) {
      const service = await store([{ ...adguard, min_tipi_version }, app('immich', 'runtipi', 'Immich')] as never);
      const { data } = await service.searchApps({});
      expect(data.map(({ urn, available }) => [urn, available])).toEqual([
        ['adguard:runtipi', false],
        ['immich:runtipi', true],
      ]);
      const reason =
        min_tipi_version === '9.0.0' ? 'Needs a newer version of Orbis.' : 'The store asks for a minimum Orbis version that cannot be read.';
      expect((await sourcesOf(service, 'adguard:runtipi'))[0]?.refusal).toBe(reason);
      expect(await urns(await store([{ ...adguard, min_tipi_version }, adguardHome] as never))).toEqual(['adguard-home:umbrel']);
    }
  });

  it('keeps an app in the categories of all its sources, whichever one is installed', async () => {
    const apps = [
      app('linkwarden', 'runtipi', 'Linkwarden', { categories: ['data'] }),
      umbrel('linkwarden', 'Linkwarden', [], { categories: ['social'] }),
    ];
    for (const installed of [[], ['linkwarden:umbrel']]) {
      const service = await store(apps, installed);
      const shown = installed[0] ?? 'linkwarden:runtipi';
      for (const category of ['data', 'social']) expect(await urns(service, { category })).toEqual([shown]);
      expect(await urns(service, { category: 'data', storeId: 'umbrel' })).toEqual([]);
      expect(await urns(service, { category: 'social', cursor: 'linkwarden:runtipi' })).toEqual([shown]);
    }
  });

  it('searches one store only by what that store says', async () => {
    const service = await store([app('hoarder', 'runtipi', 'Hoarder'), umbrel('karakeep', 'Karakeep')]);
    expect(await urns(service, { search: 'karakeep', storeId: 'runtipi' })).toEqual([]);
    expect(await urns(service, { search: 'karakeep', storeId: 'umbrel' })).toEqual(['karakeep:umbrel']);
  });

  it('matches a category and a search term from different offers without leaking either into a store filter', async () => {
    const installed = ['karakeep:umbrel'];
    const service = await store(
      [app('hoarder', 'runtipi', 'Hoarder', { categories: ['data'] }), umbrel('karakeep', 'Karakeep', [], { categories: ['social'] })],
      installed,
    );
    const filter = { category: 'data', search: 'karakeep' };
    expect(await urns(service, filter)).toEqual(['karakeep:umbrel']);
    for (const storeId of ['runtipi', 'umbrel']) expect(await urns(service, { ...filter, storeId })).toEqual([]);
    installed.length = 0;
    expect(await urns(service, filter)).toEqual(['hoarder:runtipi']);
  });

  it('says which source is installed, and keeps one that works beside an installed one that does not', async () => {
    const service = await store([adguard, umbrel('adguard-home', 'AdGuard Home', ['It needs a device.'])], ['adguard-home:umbrel']);
    const [result] = (await service.searchApps({ search: 'adguard' })).data;
    expect(result).toMatchObject({ urn: 'adguard-home:umbrel', installed: true, available: false });
    expect(result?.sources).toEqual([
      { urn: 'adguard:runtipi', store: 'runtipi store' },
      { urn: 'adguard-home:umbrel', store: 'umbrel store', installed: true, refusal: 'It needs a device.' },
    ]);
  });

  it('tells stores with the same name or none apart by their short id', async () => {
    const labels = async (names: Record<string, string>) =>
      (await sourcesOf(await store([adguard, adguardHome], [], names), 'adguard:runtipi')).map((source) => source.store);
    expect(await labels({ runtipi: 'Apps', umbrel: ' apps ' })).toEqual(['Apps (runtipi)', 'apps (umbrel)']);
    expect(await labels({ runtipi: '', umbrel: 'Umbrel' })).toEqual(['runtipi', 'Umbrel']);
    expect(await labels({ runtipi: 'Umbrel', umbrel: '' })).toEqual(['Umbrel (runtipi)', 'umbrel (umbrel)']);
  });

  it('keeps an installed app that no longer runs here while browsing, with or without an unrelated app of two stores', async () => {
    const refused = umbrel('notes', 'Notes', ['Unsupported']);
    const pair = [adguard, adguardHome];
    for (const others of [[], pair]) {
      for (const params of [{}, { category: 'utilities' }, { storeId: 'umbrel' }]) {
        const rest = others.map(({ urn }) => urn).filter((urn) => urn === ('storeId' in params ? 'adguard-home:umbrel' : 'adguard:runtipi'));
        expect(await urns(await store([refused, ...others], ['notes:umbrel']), params)).toEqual([...rest, 'notes:umbrel']);
        expect(await urns(await store([refused, ...others]), params)).toEqual(rest);
      }
    }
  });

  it('lists a better match last when it cannot run here, and an app of two stores by the one that can', async () => {
    const exact = umbrel('notes', 'Notes', ['Unsupported']);
    const partial = app('notes-server', 'runtipi', 'Family Notes Server');
    const service = await store([exact, partial]);
    expect(await urns(service, { search: 'notes' })).toEqual(['notes-server:runtipi', 'notes:umbrel']);
    expect(await urns(await store([exact, partial], ['notes:umbrel']), { search: 'notes' })).toEqual(['notes:umbrel', 'notes-server:runtipi']);

    const grouped = await store([exact, app('notes', 'runtipi', 'Notes'), partial]);
    expect(await urns(grouped)).toEqual(['notes-server:runtipi', 'notes:runtipi']);
    expect(await urns(grouped, { search: 'notes' })).toEqual(['notes:runtipi', 'notes-server:runtipi']);
    expect(await urns(grouped, { storeId: 'umbrel' })).toEqual([]);
  });

  it('groups once per change of the catalogue', async () => {
    const service = await store([adguard, adguardHome]);
    const group = vi.spyOn(service as unknown as { groupSources: () => unknown }, 'groupSources');
    await urns(service);
    await urns(service, { search: 'adguard' });
    await sourcesOf(service, 'adguard:runtipi');
    expect(group).toHaveBeenCalledOnce();
  });
});
