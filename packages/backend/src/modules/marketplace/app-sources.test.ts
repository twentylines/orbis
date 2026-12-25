import { describe, expect, it } from 'vitest';
import { groupSameApps, OTHER_APP_IDS, type CatalogueApp } from './app-sources';

const app = (urn: string, name: string, more: Partial<CatalogueApp> = {}) =>
  ({ id: urn.split(':')[0], urn, name, source: '', author: '', ...more }) as CatalogueApp;
const github = (path: string) => `https://github.com/${path}`;
const joined = (...apps: CatalogueApp[]) =>
  groupSameApps(apps)
    .groups.map((group) => group.map(({ urn }) => urn))
    .filter((group) => group.length > 1);

describe('what counts as the same app', () => {
  it('joins equal ids and names however they are written', () => {
    expect(joined(app('pihole:a', 'Pi-hole'), app('pi-hole:b', 'Pi-hole'))).toEqual([['pihole:a', 'pi-hole:b']]);
    expect(
      joined(
        app('baikal:a', 'Baïkal', { source: github('one/baikal-docker'), website: 'https://sabre.io/baikal' }),
        app('baikal:b', 'Baikal', { source: github('two/baikal'), website: 'https://www.sabre.io' }),
      ),
    ).toHaveLength(1);
  });

  it('joins every known other name, but only when something else agrees', () => {
    const maker = { author: 'Maker' };
    for (const [first, ...others] of OTHER_APP_IDS) {
      for (const other of others) {
        expect(joined(app(`${first}:a`, 'One', maker), app(`${other}:b`, 'Two', maker))).toEqual([[`${first}:a`, `${other}:b`]]);
        expect(joined(app(`${first}:a`, 'One'), app(`${other}:b`, 'Two'))).toEqual([]);
      }
    }
    const hoarder = app('hoarder:a', 'Hoarder (karakeep)', { source: github('hoarder-app/hoarder') });
    expect(joined(hoarder, app('karakeep:b', 'Karakeep', { source: github('karakeep-app/karakeep') }))).toHaveLength(1);
    const minio = app('minio:a', 'Minio (SILO)', { source: github('pgsty/silo') });
    expect(joined(minio, app('silo:b', 'Silo', { source: github('farm/silo') }))).toEqual([]);
    expect(joined(minio, app('silo:b', 'Silo', { source: github('pgsty/silo') }))).toHaveLength(1);
  });

  it('leaves a successor by somebody else apart', () => {
    const original = app('pingvin-share:b', 'Pingvin Share', {
      source: github('stonith404/pingvin-share'),
      website: 'https://stonith404.github.io/pingvin-share',
      author: 'Elias Schneider',
    });
    const successor = { source: github('smp46/pingvin-share-x'), website: 'https://smp46.github.io/pingvin-share-x', author: 'stonith404' };
    for (const name of ['Pingvin Share X', 'Pingvin Share']) expect(joined(app('pingvin-share:a', name, successor), original)).toEqual([]);
  });

  it('joins a group only when every pair in it matches', () => {
    const board = (store: string, source: string, website: string) =>
      app(`board:${store}`, 'Board', { source: github(source), website, author: store });
    const [a, b, c] = [
      board('a', 'alice/board', 'https://alice.example'),
      board('b', 'alice/board', 'https://carol.example'),
      board('c', 'carol/board', 'https://carol.example'),
    ] as const;
    for (const order of [
      [a, b, c],
      [c, b, a],
      [b, a, c],
      [a, c, b],
    ]) {
      const groups = joined(...order);
      expect(groups).toHaveLength(1);
      expect([...(groups[0] ?? [])].sort()).toEqual(['board:a', 'board:b']);
    }
  });

  it('needs a second sign when only the id or only the name is equal', () => {
    const a = app('wg-easy:a', 'WireGuard', { source: github('wg-easy/wg-easy'), author: 'WeeJeWel' });
    expect(joined(a, app('wireguard:b', 'WireGuard', { source: github('wg-easy/wg-easy') }))).toHaveLength(1);
    expect(joined(a, app('tunnel:b', 'WireGuard', { source: github('somebody/vpn'), author: 'Somebody' }))).toEqual([]);
    expect(
      joined(app('ghost:a', 'Ghost Production', { author: 'Ghost Foundation' }), app('ghost:b', 'Ghost', { author: 'Ghost Foundation' })),
    ).toHaveLength(1);
    expect(joined(app('ghost:a', 'Ghost Production'), app('ghost:b', 'Ghost'))).toEqual([]);
    expect(joined(app('notes:a', 'Joplin'), app('notes:b', 'Memos'))).toEqual([]);
  });

  it('leaves different projects with the same id and name apart and marks both', () => {
    const { groups, lookalikes } = groupSameApps([
      app('board:a', 'Board', { source: github('alice/kanban'), website: 'https://alice.example', author: 'Alice' }),
      app('board:b', 'Board', { source: github('bob/whiteboard-server'), website: 'https://bob.example', author: 'Robert' }),
      app('other:a', 'Other'),
    ]);
    expect(groups).toHaveLength(3);
    expect([...lookalikes]).toEqual(['board:a', 'board:b']);
  });

  it('never joins because of a shared image, project link or maker alone', () => {
    const shared = { source: github('ollama/ollama'), author: 'Ollama', website: 'https://ollama.com' };
    expect(joined(app('ollama-amd:a', 'Ollama - AMD', shared), app('ollama:b', 'Ollama', shared))).toEqual([]);
    expect(joined(app('appwrite:a', 'Appwrite'), app('plausible:b', 'Plausible'))).toEqual([]);
  });

  it('keeps the apps of one store apart and picks the closest partner in the other one', () => {
    const source = github('node-red/node-red');
    const apps = [
      app('node-red:b', 'Node-RED (Bitcoin)', { source }),
      app('node-red-standalone:b', 'Node-RED', { source }),
      app('nodered:a', 'Node-RED', { source }),
    ];
    expect(joined(...apps)).toEqual([['node-red-standalone:b', 'nodered:a']]);
    expect(groupSameApps(apps).groups).toHaveLength(2);
    expect(joined(...[...apps].reverse())).toEqual([['nodered:a', 'node-red-standalone:b']]);
  });

  it('joins the same app of three stores once', () => {
    const source = github('karakeep-app/karakeep');
    expect(
      joined(app('hoarder:a', 'Hoarder', { source }), app('karakeep:b', 'Karakeep', { source }), app('karakeep:c', 'Karakeep', { source })),
    ).toEqual([['hoarder:a', 'karakeep:b', 'karakeep:c']]);
  });
});
