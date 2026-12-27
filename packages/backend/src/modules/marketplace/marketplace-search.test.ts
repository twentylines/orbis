import { describe, expect, it, vi } from 'vitest';
import type { AppStoreService } from '../app-stores/app-store.service';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { SearchAppsDto } from './dto/marketplace.dto';
import { MarketplaceService } from './marketplace.service';

const searchFixture = () =>
  new MarketplaceService(
    { getConfig: () => ({ architecture: 'amd64', version: '4.10.1' }) } as ConfigurationService,
    {} as never,
    {} as never,
    { getInstalledAppUrns: async () => [] } as never,
  );

describe('marketplace search used by Store, global search and cluster installation', () => {
  it('validates a mixed page before JSON serialization without inventing compatibility', async () => {
    const service = searchFixture();
    const native = {
      id: 'notes',
      urn: 'notes:tools',
      name: 'Notes',
      short_desc: 'Write',
      categories: ['utilities'],
      deprecated: false,
      available: true,
      created_at: 0,
      supported_architectures: ['amd64'],
    };
    const umbrel = {
      ...native,
      id: 'zettel',
      urn: 'zettel:umbrel',
      name: 'Notes for Umbrel',
      available: false,
      catalog_format: 'umbrel',
      compatibility: { supported: false, reasons: ['Unsupported'], requires_auth: true },
    };
    vi.spyOn(service, 'getAvailableApps').mockResolvedValue([native, umbrel] as never);
    expect((await service.searchApps({})).data).toEqual([native]);
    expect((await service.searchApps({ category: 'utilities' })).total).toBe(1);
    const result = await service.searchApps({ search: 'notes' });
    expect(SearchAppsDto.parseUnknown(result).data).toEqual([native, umbrel]);
    expect(result.data[0]).not.toHaveProperty('compatibility');
    expect(result.data[0]).not.toHaveProperty('catalog_format');
  });

  it('keeps detail fields off the wire without changing the cached catalogue', async () => {
    const service = searchFixture();
    const info = {
      id: 'notes',
      urn: 'notes:tools',
      name: 'Notes',
      short_desc: 'Write',
      categories: ['utilities'],
      gallery: ['screen.png'],
      release_notes: 'New',
      form_fields: ['token'],
      compatibility: { supported: false },
    };
    vi.spyOn(service, 'getAvailableApps').mockResolvedValue([info] as never);
    expect(JSON.parse(JSON.stringify(await service.searchApps({ search: 'notes' }))).data).toEqual([
      { id: info.id, urn: info.urn, name: info.name, short_desc: info.short_desc, categories: info.categories, compatibility: info.compatibility },
    ]);
    expect(info.gallery).toEqual(['screen.png']);
  });

  it('matches punctuation, typos and fragments while preserving ranking, filters and cursors', async () => {
    const service = searchFixture();
    const apps = [
      { id: 'pihole', urn: 'pihole:tools', name: 'Pi-hole', short_desc: 'DNS filtering', categories: ['network'] },
      { id: 'pihloe', urn: 'pihloe:tools', name: 'Pihloe', short_desc: '', categories: ['network'] },
      { id: 'jellyfin', urn: 'jellyfin:tools', name: 'Jellyfin', short_desc: 'Media', categories: ['media'] },
    ];
    vi.spyOn(service, 'getAvailableApps').mockResolvedValue(apps as never);
    for (const search of ['pihole', 'pihol', 'pi.hole']) {
      const result = await service.searchApps({ search, category: 'network', pageSize: 1 });
      expect(result.data[0]?.name).toBe('Pi-hole');
      expect(result.total).toBeGreaterThanOrEqual(1);
    }
    const first = await service.searchApps({ search: 'pihole', pageSize: 1 });
    expect(first.total).toBe(2);
    const next = await service.searchApps({ search: 'pihole', pageSize: 1, cursor: first.nextCursor });
    expect(next.data[0]?.name).toBe('Pihloe');
    expect((await service.searchApps({ search: 'jelyfin' })).data[0]?.name).toBe('Jellyfin');
    expect((await service.searchApps({ search: 'jelyfin', category: 'network' })).total).toBe(0);
    expect((await service.searchApps({ search: 'nothing matches' })).total).toBe(0);
  });
});

function catalogueFixture() {
  let revision = 0;
  const service = new MarketplaceService(
    { getConfig: () => ({ architecture: 'amd64' }) } as ConfigurationService,
    {} as never,
    { debug: vi.fn() } as unknown as LoggerService,
    { getCatalogueRevision: () => revision, getAllAppStores: async () => [] } as unknown as AppStoreService,
  );
  return { service, advanceRevision: () => ++revision };
}

describe('catalogue scan reuse', () => {
  it('drops idle catalogues without rescanning or expiring a newer revision early', async () => {
    vi.useFakeTimers();
    const { service, advanceRevision } = catalogueFixture();
    const scan = vi.spyOn(service, 'getAvailableAppUrns').mockResolvedValue([]);
    try {
      await service.getAvailableApps();
      vi.advanceTimersByTime(60_000);
      advanceRevision();
      const current = await service.getAvailableApps();
      vi.advanceTimersByTime(14 * 60_000);
      expect(await service.getAvailableApps()).toBe(current);
      vi.advanceTimersByTime(60_000);
      expect(service).toHaveProperty('catalogue', undefined);
      expect(scan).toHaveBeenCalledTimes(2);
      await service.getAvailableApps();
      expect(scan).toHaveBeenCalledTimes(3);
    } finally {
      service.onModuleDestroy();
      vi.useRealTimers();
    }
  });

  it('shares one scan across eight cold reads and caches a valid empty snapshot', async () => {
    const { service } = catalogueFixture();
    const scan = vi.spyOn(service, 'getAvailableAppUrns').mockResolvedValue([]);
    expect(await Promise.all(Array.from({ length: 8 }, () => service.getAvailableApps()))).toEqual(Array.from({ length: 8 }, () => []));
    for (let warmRead = 0; warmRead < 3; warmRead++) expect(await service.getAvailableApps()).toEqual([]);
    expect(scan).toHaveBeenCalledOnce();
  });

  it('replaces an in-flight obsolete scan without running two scans in parallel', async () => {
    const { service, advanceRevision } = catalogueFixture();
    const oldScan = Promise.withResolvers<never>();
    const currentScan = Promise.withResolvers<never[]>();
    const scan = vi.spyOn(service, 'getAvailableAppUrns').mockReturnValueOnce(oldScan.promise).mockReturnValueOnce(currentScan.promise);
    const reader = service.getAvailableApps();
    advanceRevision();
    const secondReader = service.getAvailableApps();
    expect(scan).toHaveBeenCalledOnce();
    oldScan.reject(new Error('obsolete checkout'));
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2));
    currentScan.resolve([]);
    await expect(Promise.all([reader, secondReader])).resolves.toEqual([[], []]);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('retries a failed current scan and invalidates a warm snapshot when the store mapping changes', async () => {
    const { service } = catalogueFixture();
    const scan = vi.spyOn(service, 'getAvailableAppUrns').mockRejectedValueOnce(new Error('transient I/O')).mockResolvedValue([]);
    await expect(service.getAvailableApps()).rejects.toThrow('transient I/O');
    await expect(service.getAvailableApps()).resolves.toEqual([]);
    expect(scan).toHaveBeenCalledTimes(2);
    await service.initialize({ refreshRepositories: false });
    await expect(service.getAvailableApps()).resolves.toEqual([]);
    expect(scan).toHaveBeenCalledTimes(3);
  });

  it('does not publish a successful scan from an obsolete store mapping', async () => {
    const { service } = catalogueFixture();
    const previous = Promise.withResolvers<never[]>();
    const scan = vi.spyOn(service, 'getAvailableAppUrns').mockReturnValueOnce(previous.promise).mockResolvedValueOnce([]);
    const reader = service.getAvailableApps();
    await service.initialize({ refreshRepositories: false });
    previous.resolve([]);
    await expect(reader).resolves.toEqual([]);
    await expect(service.getAvailableApps()).resolves.toEqual([]);
    expect(scan).toHaveBeenCalledTimes(2);
  });
});
