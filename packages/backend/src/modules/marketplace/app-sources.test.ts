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
      joined(app('baikal:a', 'Baïkal', { source: github('one/baikal-docker') }), app('baikal:b', 'Baikal', { source: github('two/baikal') })),
    ).toHaveLength(1);
  });

  it('joins every known other name', () => {
    for (const [first, ...others] of OTHER_APP_IDS) {
      for (const other of others) expect(joined(app(`${first}:a`, 'One'), app(`${other}:b`, 'Two'))).toEqual([[`${first}:a`, `${other}:b`]]);
    }
  });

  it('needs a second sign when only the id or only the name is equal', () => {
    const a = app('wg-easy:a', 'WireGuard', { source: github('wg-easy/wg-easy'), author: 'WeeJeWel' });
    expect(joined(a, app('wireguard:b', 'WireGuard', { source: github('wg-easy/wg-easy') }))).toHaveLength(1);
    expect(joined(a, app('tunnel:b', 'WireGuard', { source: github('somebody/vpn'), author: 'Somebody' }))).toEqual([]);
    expect(joined(app('ghost:a', 'Ghost Production'), app('ghost:b', 'Ghost'))).toHaveLength(1);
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
    expect(joined(app('hoarder:a', 'Hoarder'), app('karakeep:b', 'Karakeep'), app('karakeep:c', 'Karakeep'))).toEqual([
      ['hoarder:a', 'karakeep:b', 'karakeep:c'],
    ]);
  });
});
