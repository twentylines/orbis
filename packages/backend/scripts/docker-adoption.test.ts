import { afterEach, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type Dockerode from 'dockerode';
import { createDockerAdoptionPlan, hasUnmappedLayerChanges, pathContains } from '../src/modules/docker-apps/docker-adoption-plan';
import { AdoptionStorage, readAdoptionArchive } from '../src/modules/docker-apps/docker-adoption-storage';
import {
  assertExternalAdoptionSourceAvailable,
  hasPendingDockerAdoption,
  holdDockerAdoption,
  readPendingDockerAdoption,
} from '../src/modules/docker-apps/docker-adoption-journal';

const image = `sha256:${'a'.repeat(64)}`;
const urn = 'sample:catalogue';
const targetHostPath = '/opt/orbis/app-data/catalogue/sample';
const sourceId = 'b'.repeat(64);
const reviews = { sourceId, target: urn, reviewId: 'c'.repeat(64), installId: 'd1111111-1111-4111-8111-111111111111' };

function fixtureEntry<T>(value: T | undefined): T {
  assert(value !== undefined, 'Missing Docker fixture entry');
  return value;
}

function container(number: number, source: boolean, service: string, type: 'bind' | 'volume' = 'bind') {
  const id = createHash('sha256').update(String(number)).digest('hex');
  return {
    Id: id,
    Image: image,
    Name: `/${source ? 'source' : 'target'}-${service}`,
    Config: {
      Image: 'example/fixture:1.0',
      Hostname: id.slice(0, 12),
      Env: ['DB_PASSWORD=synthetic-fixture-secret'],
      Labels: {
        'com.docker.compose.project': source ? 'external' : 'sample_catalogue',
        'com.docker.compose.service': service,
        ...(source ? {} : { 'runtipi.managed': 'true', 'runtipi.appurn': urn }),
      },
    },
    HostConfig: { NetworkMode: 'project_default', RestartPolicy: { Name: source ? 'no' : 'unless-stopped' } },
    Mounts: [
      {
        Source: source ? `/srv/external/${service}` : `${targetHostPath}/data/${service}`,
        Destination: '/data',
        Type: type,
        Name: type === 'volume' ? `external_${service}` : undefined,
        RW: true,
      },
    ],
    State: {
      Running: false,
      Status: source ? 'exited' : 'created',
      ExitCode: 0,
      StartedAt: source ? '2026-12-03T00:00:00Z' : '0001-01-01T00:00:00Z',
      FinishedAt: '2026-12-03T00:01:00Z',
    },
    NetworkSettings: { Networks: { project_default: { Aliases: [service] } } },
  } as unknown as Dockerode.ContainerInspectInfo;
}

function fixture(multiple = false) {
  return {
    daemon: 'daemon-one',
    sourceId,
    sources: [container(1, true, 'web'), ...(multiple ? [container(3, true, 'db', 'volume')] : [])],
    targets: [container(2, false, 'web'), ...(multiple ? [container(4, false, 'db')] : [])],
    target: { urn, version: 2, displayVersion: '1.0', installId: 'install-id', appId: 7, createdAt: 10, packageSha256: 'd'.repeat(64) },
    targetHostPath,
    sourceNetworkIds: ['source-network'],
    targetNetworkIds: ['target-network'],
  };
}

test('matches a complete Docker app to a stopped catalogue deployment without leaking secrets', () => {
  const result = createDockerAdoptionPlan(fixture());
  expect(result.storage).toHaveLength(1);
  expect(result.storage[0]?.relativePath).toBe('data/web');
  expect(result.target.urn).toBe(urn);
  expect(JSON.stringify(result)).not.toContain('synthetic-fixture-secret');
});

test('maps private database and web services together, including a local named source volume', () => {
  const input = fixture(true);
  const result = createDockerAdoptionPlan(input);
  expect(result.storage.map((item) => [item.service, item.sourceType])).toEqual([
    ['db', 'volume'],
    ['web', 'bind'],
  ]);
  expect(result.services.every((item) => item.imageId === image)).toBe(true);
  expect(createDockerAdoptionPlan({ ...input, sourceNetworkIds: ['changed'] }).reviewId).not.toBe(result.reviewId);
  expect(createDockerAdoptionPlan({ ...input, daemon: 'daemon-two' }).reviewId).not.toBe(result.reviewId);
  expect(createDockerAdoptionPlan({ ...input, target: { ...input.target, packageSha256: 'e'.repeat(64) } }).reviewId).not.toBe(result.reviewId);
});

test('rejects an incompatible database image and a partial Compose project', () => {
  const incompatible = fixture(true);
  fixtureEntry(incompatible.sources[1]).Image = `sha256:${'e'.repeat(64)}`;
  expect(() => createDockerAdoptionPlan(incompatible)).toThrow('different image digests');
  const partial = fixture(true);
  partial.targets.pop();
  expect(() => createDockerAdoptionPlan(partial)).toThrow('one matching container');
});

test('accepts Docker’s empty address fields on prepared containers and rejects configured addresses', () => {
  const input = fixture(true);
  const addresses = { IPv4Address: '', IPv6Address: '' };
  for (const target of input.targets) {
    Object.assign(fixtureEntry(Object.values(target.NetworkSettings.Networks)[0]), { IPAMConfig: addresses });
  }
  expect(createDockerAdoptionPlan(input).storage).toHaveLength(2);
  addresses.IPv4Address = '172.30.0.9';
  expect(() => createDockerAdoptionPlan(input)).toThrow('special networking');
});

test('accepts Docker-created mountpoints without ignoring other writable-layer changes', () => {
  const destinations = new Set(['/fixture-data']);
  const mountpoint = { Path: '/fixture-data', Kind: 1 };
  expect(hasUnmappedLayerChanges(Buffer.from('null\n'), destinations)).toBe(false);
  expect(hasUnmappedLayerChanges(Buffer.from('[]'), destinations)).toBe(true);
  expect(hasUnmappedLayerChanges([mountpoint], destinations)).toBe(false);
  expect(hasUnmappedLayerChanges([mountpoint, { Path: '/fixture-data/hidden', Kind: 1 }], destinations)).toBe(true);
  expect(hasUnmappedLayerChanges([{ ...mountpoint, Kind: 0 }], destinations)).toBe(true);
  expect(hasUnmappedLayerChanges([{ Path: '/run/postgresql', Kind: 0 }], destinations)).toBe(true);
});

test('treats a root bind as shared storage and an empty Docker path as unresolved', () => {
  expect(pathContains('/', '/srv/external/data')).toBe(true);
  expect(pathContains('', '/srv/external/data')).toBe(false);
});

test('rejects changed secrets, proxy labels, previously started targets and shared storage', () => {
  const changed = fixture();
  fixtureEntry(changed.targets[0]).Config.Env = ['DB_PASSWORD=other'];
  expect(() => createDockerAdoptionPlan(changed)).toThrow('Runtime settings differ');
  const started = fixture();
  fixtureEntry(started.targets[0]).State.StartedAt = '2026-12-03T00:01:00Z';
  expect(() => createDockerAdoptionPlan(started)).toThrow('never started');
  const proxy = fixture();
  fixtureEntry(proxy.sources[0]).Config.Labels['traefik.http.routers.web.rule'] = 'fixture';
  expect(() => createDockerAdoptionPlan(proxy)).toThrow('proxy routing');
  const shared = fixture(true);
  const [first, second] = shared.sources;
  fixtureEntry(fixtureEntry(second).Mounts[0]).Source = fixtureEntry(fixtureEntry(first).Mounts[0]).Source;
  expect(() => createDockerAdoptionPlan(shared)).toThrow('Overlapping or shared');
});

test('refuses an ambiguous service match and binds the actual network aliases to the review', () => {
  const ambiguous = fixture(true);
  fixtureEntry(ambiguous.targets[1]).Config.Labels['com.docker.compose.service'] = 'web';
  expect(() => createDockerAdoptionPlan(ambiguous)).toThrow('do not map uniquely');
  const original = fixture();
  const before = createDockerAdoptionPlan(original);
  const network = fixtureEntry(Object.values(fixtureEntry(original.targets[0]).NetworkSettings.Networks)[0]);
  network.Aliases = ['web', 'updated-alias'];
  expect(createDockerAdoptionPlan(original).reviewId).not.toBe(before.reviewId);
});

test('stopping the source without disabling its Docker restart policy is insufficient', () => {
  const active = fixture();
  fixtureEntry(active.sources[0]).HostConfig.RestartPolicy = { Name: 'always' };
  expect(() => createDockerAdoptionPlan(active)).toThrow('disable its Docker restart policy');
});

const temporary: string[] = [];
afterEach(async () => {
  for (const directory of temporary.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});
async function directory() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-adoption-'));
  temporary.push(root);
  return root;
}

function archive(entries: { name: string; type: string; content?: string }[]) {
  const pieces: Buffer[] = [];
  for (const file of entries) {
    const value = Buffer.from(file.content ?? '');
    const header = Buffer.alloc(512);
    header.write(file.name);
    for (const [offset, size, number] of [
      [100, 8, file.type === '5' ? 0o750 : 0o640],
      [108, 8, process.getuid?.() ?? 0],
      [116, 8, process.getgid?.() ?? 0],
      [124, 12, value.length],
      [136, 12, 1700000000],
    ] as const) {
      header.write(number.toString(8).padStart(size - 1, '0'), offset);
    }
    header.fill(32, 148, 156);
    header.write(file.type, 156);
    header.write('ustar\0' + '00', 257);
    const sum = header.reduce((prior, byte) => prior + byte, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    pieces.push(header, value, Buffer.alloc((512 - (value.length % 512)) % 512));
  }
  return Readable.from([Buffer.concat([...pieces, Buffer.alloc(1024)])]);
}

const tree = (content: string) => [
  { name: 'data/', type: '5' },
  { name: 'data/settings', type: '0', content },
];

test('copies populated data with the expected mode, owner, content and a reproducible digest', async () => {
  const root = await directory();
  const target = path.join(root, 'copy');
  const first = await readAdoptionArchive(archive(tree('persisted setting')), 'data', target);
  expect(await fs.readFile(path.join(target, 'settings'), 'utf8')).toBe('persisted setting');
  const stat = await fs.stat(path.join(target, 'settings'));
  expect(stat.mode & 0o777).toBe(0o640);
  expect(stat.uid).toBe(process.getuid?.() ?? 0);
  expect(first).toBe(await readAdoptionArchive(archive(tree('persisted setting')), 'data', undefined));
  expect(first).not.toBe(await readAdoptionArchive(archive(tree('changed')), 'data', undefined));
});

test('refuses directory escapes, links and special files in a source archive', async () => {
  for (const item of [
    { name: 'data/../outside', type: '0' },
    { name: 'data/link', type: '2' },
    { name: 'data/socket', type: '3' },
  ]) {
    await expect(readAdoptionArchive(archive([{ name: 'data/', type: '5' }, item]), 'data', undefined)).rejects.toThrow('copied safely');
  }
});

test('interrupted adoption blocks both managed and external lifecycle operations until the approved claim is released', async () => {
  const root = await directory();
  await fs.mkdir(path.join(root, 'state'));
  expect(await hasPendingDockerAdoption(root, urn)).toBe(false);
  const first = await holdDockerAdoption(root, reviews);
  await first.close();
  expect(await hasPendingDockerAdoption(root, urn)).toBe(true);
  expect(await readPendingDockerAdoption(root, sourceId)).toEqual(reviews);
  await expect(assertExternalAdoptionSourceAvailable(root, sourceId)).rejects.toThrow('needs recovery');
  await expect(holdDockerAdoption(root, { ...reviews, reviewId: 'd'.repeat(64) })).rejects.toThrow('needs recovery');
  await assertExternalAdoptionSourceAvailable(root, sourceId, reviews.reviewId);
  const reopened = await holdDockerAdoption(root, reviews);
  await reopened.finish();
  await reopened.close();
  expect(await hasPendingDockerAdoption(root, urn)).toBe(false);
});

test.skipIf(process.platform !== 'linux')('publishes a nested bind once and verifies a restart with durable identity', async () => {
  const root = await directory();
  await fs.mkdir(path.join(root, 'data', 'web'), { recursive: true });
  const held = await AdoptionStorage.open(root, reviews.reviewId, true);
  const signal = AbortSignal.timeout(10_000);
  const copy = await held.capture('data/web', 'data', async () => archive(tree('state from the original')), signal);
  await held.writeProof('snapshot.json', [copy]);
  await held.publish(copy);
  await held.close();
  const recovered = await AdoptionStorage.open(root, reviews.reviewId, false);
  await recovered.publish(JSON.parse(await recovered.readProof('snapshot.json'))[0]);
  expect(await fs.readFile(path.join(root, 'data/web/settings'), 'utf8')).toBe('state from the original');
  await recovered.close();
});

test.skipIf(process.platform !== 'linux')('leaves the managed bind empty when input changes during copy', async () => {
  const root = await directory();
  await fs.mkdir(path.join(root, 'storage'));
  const held = await AdoptionStorage.open(root, reviews.reviewId, true);
  let calls = 0;
  try {
    await expect(
      held.capture('storage', 'data', async () => archive(tree(++calls === 1 ? 'original' : 'changed')), AbortSignal.timeout(10_000)),
    ).rejects.toThrow('copied safely');
    expect(await fs.readdir(path.join(root, 'storage'))).toEqual([]);
  } finally {
    await held.close();
  }
});
