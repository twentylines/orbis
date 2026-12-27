import type { AppInfo } from '@runtipi/common/schemas';
import { normaliseSearch } from '@runtipi/common/search';
import type { AppUrn } from '@runtipi/common/types';
import { extractAppUrn } from '@/common/helpers/app-helpers';

export type CatalogueApp = Pick<AppInfo, 'id' | 'urn' | 'name'> & Partial<AppInfo>;

/** Ids that stores use for one app although neither the id nor the name is the same. */
export const OTHER_APP_IDS = [
  ['adguard', 'adguard-home'],
  ['changedetection', 'changedetection-io'],
  ['eclipse-mosquitto', 'mosquitto'],
  ['firefly-iii-data-importer', 'firefly-iii-importer'],
  ['hoarder', 'karakeep'],
  ['kiwix-serve', 'kiwix'],
  ['minio', 'silo'],
  ['mqttx', 'mqttx-web'],
  ['plausible-ce', 'plausible'],
  ['stalwart-mail', 'stalwart'],
  ['trilium', 'trilium-notes'],
  ['umami-analytics', 'umami'],
] as const;

/** Projects that moved to another owner, checked by hand. */
const MOVED_PROJECTS = new Map([['github.com/hoarder-app/hoarder', 'github.com/karakeep-app/karakeep']]);

const compact = (value: string) => normaliseSearch(value).replaceAll(' ', '');
const otherIds = new Map(OTHER_APP_IDS.flatMap(([first, ...others]) => [first, ...others].map((id) => [compact(id), compact(first)] as const)));

const codeHosts = /^(?:github\.com|gitlab\.com|codeberg\.org|bitbucket\.org|hub\.docker\.com|ghcr\.io)$/;
function address(value: string | undefined) {
  try {
    const url = value && URL.parse(value);
    if (!url) return;
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const [first = '', second = ''] = url.pathname.toLowerCase().split('/').filter(Boolean);
    const project = `${host}/${first}/${second.replace(/\.git$/, '')}`;
    const [, owner = '', repository = ''] = (MOVED_PROJECTS.get(project) ?? project).split('/');
    return { host, owner, repository: compact(repository), code: codeHosts.test(host) };
  } catch {
    return;
  }
}

function identity(app: CatalogueApp) {
  const source = address(app.source);
  const website = address(app.website);
  const id = compact(app.id);
  return {
    store: extractAppUrn(app.urn).appStoreId,
    id,
    name: compact(app.name),
    known: otherIds.get(id) ?? id,
    author: compact(address(app.author)?.owner || app.author || ''),
    project: source?.code && source.repository ? source : undefined,
    owner: source?.code ? `${source.host}/${source.owner}` : undefined,
    sites: [source, website].flatMap((entry) => (entry && !entry.code ? [entry.host] : [])),
  };
}
type Identity = ReturnType<typeof identity>;

const sameProject = (a: Identity, b: Identity) =>
  Boolean(a.project && b.project && a.owner === b.owner && a.project.repository === b.project.repository);
const sameSite = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

/** Whether both stores name the same maker: a code owner, a website or an author. */
const agrees = (a: Identity, b: Identity) =>
  Boolean(a.owner && a.owner === b.owner) ||
  a.sites.some((site) => b.sites.some((other) => sameSite(site, other))) ||
  Boolean(a.author && a.author === b.author);

/** Without a pair of owners or a pair of websites, nothing speaks against two apps with one id and one name. */
const comparable = (a: Identity, b: Identity) => Boolean((a.owner && b.owner) || (a.sites.length && b.sites.length));

/** How sure it is that two apps are the same. Zero leaves them apart. Two results for one app do less harm than one for two apps. */
function likeness(a: Identity, b: Identity) {
  const id = a.id === b.id;
  const name = a.name === b.name;
  const known = a.known === b.known && !id;
  if (a.store === b.store || (!id && !name && !known)) return 0;
  const unopposed = id && name && !comparable(a, b);
  if (!agrees(a, b) && !unopposed) return 0;
  return (sameProject(a, b) ? 8 : 0) + (name ? 4 : 0) + (known ? 2 : 0) + (id ? 1 : 0);
}

/**
 * Joins the apps of different stores that are the same app. Every app of a group must match every other one, and two apps
 * of one store always stay apart. Apps with the same name that are not joined are returned as `lookalikes`.
 */
export function groupSameApps<App extends CatalogueApp>(apps: App[]): { groups: App[][]; lookalikes: Set<AppUrn> } {
  const first = apps[0];
  if (!first) return { groups: [], lookalikes: new Set() };
  const store = extractAppUrn(first.urn).appStoreId;
  if (apps.every((app) => extractAppUrn(app.urn).appStoreId === store)) return { groups: apps.map((app) => [app]), lookalikes: new Set() };

  const entries = apps.map((app) => ({ app, ...identity(app) }));
  const buckets = new Map<string, typeof entries>();
  for (const entry of entries) {
    for (const key of [`id ${entry.known}`, `name ${entry.name}`]) {
      const bucket = buckets.get(key);
      if (bucket) bucket.push(entry);
      else buckets.set(key, [entry]);
    }
  }

  const pairs = [];
  for (const bucket of buckets.values()) {
    for (const [index, a] of bucket.entries()) {
      for (let j = index + 1; j < bucket.length; j++) {
        const b = bucket[j];
        if (!b) continue;
        const score = likeness(a, b);
        if (score) pairs.push({ a, b, score });
      }
    }
  }
  pairs.sort((x, y) => y.score - x.score);

  const groupOf = new Map(entries.map((entry) => [entry, [entry]]));
  for (const { a, b } of pairs) {
    const [first, second] = [groupOf.get(a), groupOf.get(b)];
    if (!first || !second || first === second) continue;
    if (!first.every((one) => second.every((other) => likeness(one, other)))) continue;
    first.push(...second);
    for (const entry of second) groupOf.set(entry, first);
  }

  const lookalikes = new Set<AppUrn>();
  for (const [key, bucket] of buckets) {
    if (!key.startsWith('name ') || new Set(bucket.map(({ store }) => store)).size < 2) continue;
    const groups = new Set(bucket.map((entry) => groupOf.get(entry)));
    if (groups.size > 1) for (const group of groups) for (const { app } of group ?? []) lookalikes.add(app.urn);
  }
  return { groups: [...new Set(groupOf.values())].map((group) => group.map(({ app }) => app)), lookalikes };
}
