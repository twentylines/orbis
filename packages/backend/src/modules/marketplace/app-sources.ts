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

const compact = (value: string) => normaliseSearch(value).replaceAll(' ', '');
const otherIds = new Map(OTHER_APP_IDS.flatMap(([first, ...others]) => [first, ...others].map((id) => [compact(id), compact(first)] as const)));

const codeHosts = /^(?:github\.com|gitlab\.com|codeberg\.org|bitbucket\.org|hub\.docker\.com|ghcr\.io)$/;
function address(value: string | undefined) {
  try {
    const url = new URL(value ?? '');
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const [owner = '', repository = ''] = url.pathname.toLowerCase().split('/').filter(Boolean);
    return { host, owner, repository: compact(repository.replace(/\.git$/, '')), code: codeHosts.test(host) };
  } catch {
    return;
  }
}

function identity(app: CatalogueApp) {
  const source = address(app.source);
  const website = address(app.website);
  const id = compact(app.id);
  return {
    app,
    store: extractAppUrn(app.urn).appStoreId,
    id,
    name: compact(app.name),
    known: otherIds.get(id) ?? id,
    author: compact(app.author ?? ''),
    project: source?.code && source.repository ? source : undefined,
    owner: source?.code ? `${source.host}/${source.owner}` : undefined,
    sites: [source, website].flatMap((entry) => (entry && !entry.code ? [entry.host] : [])),
  };
}
type Identity = ReturnType<typeof identity>;

const contains = (a: string, b: string) => Math.min(a.length, b.length) > 2 && (a.includes(b) || b.includes(a));
const sameProject = (a: Identity, b: Identity) =>
  Boolean(a.project && b.project && a.owner === b.owner && a.project.repository === b.project.repository);

/** Whether two apps that share an id or a name also share anything about who makes them. */
const related = (a: Identity, b: Identity) =>
  Boolean(a.owner && a.owner === b.owner) ||
  contains(a.project?.repository ?? '', b.project?.repository ?? '') ||
  a.sites.some((site) => b.sites.includes(site)) ||
  contains(a.author, b.author);

/** How sure it is that two apps are the same. Zero leaves them apart. */
function likeness(a: Identity, b: Identity) {
  const id = a.id === b.id;
  const name = a.name === b.name;
  const known = a.known === b.known && !id;
  if (!id && !name && !known) return 0;
  const traceable = Boolean((a.owner || a.sites.length) && (b.owner || b.sites.length));
  const agreed = known || related(a, b) || (id && name ? !traceable : id ? contains(a.name, b.name) : contains(a.id, b.id));
  if (!agreed) return 0;
  return (sameProject(a, b) ? 8 : 0) + (name ? 4 : 0) + (known ? 2 : 0) + (id ? 1 : 0);
}

/**
 * Joins the apps of different stores that are the same app. Two apps of one store always stay apart, because that store
 * already tells them apart. Apps that look the same but cannot be joined safely are returned as `lookalikes`.
 */
export function groupSameApps<App extends CatalogueApp>(apps: App[]): { groups: App[][]; lookalikes: Set<AppUrn> } {
  const entries = apps.map(identity);
  const buckets = new Map<string, number[]>();
  entries.forEach(({ known, name }, index) => {
    for (const key of [`id ${known}`, `name ${name}`]) buckets.set(key, [...(buckets.get(key) ?? []), index]);
  });

  const pairs = new Map<string, { a: number; b: number; score: number }>();
  for (const bucket of buckets.values()) {
    for (const [position, a] of bucket.entries()) {
      for (const b of bucket.slice(position + 1)) {
        const [first, second] = [entries[a], entries[b]];
        if (!first || !second || first.store === second.store) continue;
        const score = likeness(first, second);
        if (score) pairs.set(`${a} ${b}`, { a, b, score });
      }
    }
  }

  const groupOf = apps.map((app, index) => ({ members: [{ app, store: entries[index]?.store }] }));
  for (const { a, b } of [...pairs.values()].sort((x, y) => y.score - x.score || x.a - y.a || x.b - y.b)) {
    const [first, second] = [groupOf[a], groupOf[b]];
    if (!first || !second || first === second) continue;
    if (first.members.some(({ store }) => second.members.some((member) => member.store === store))) continue;
    first.members.push(...second.members);
    groupOf.forEach((group, index) => {
      if (group === second) groupOf[index] = first;
    });
  }

  const lookalikes = new Set<AppUrn>();
  for (const [key, bucket] of buckets) {
    if (!key.startsWith('name ') || new Set(bucket.map((index) => groupOf[index])).size < 2) continue;
    if (new Set(bucket.map((index) => entries[index]?.store)).size < 2) continue;
    for (const index of bucket) for (const { app } of groupOf[index]?.members ?? []) lookalikes.add(app.urn);
  }
  return { groups: [...new Set(groupOf)].map(({ members }) => members.map(({ app }) => app)), lookalikes };
}
