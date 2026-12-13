import { createHash } from 'node:crypto';
import type Dockerode from 'dockerode';
import { describe, expect, it } from 'vitest';
import { requireAppStorageOwners } from '../docker/app-storage-inventory';
import { AppStorageWitness, decodeAppStorageObservation } from './app-storage-observation';

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return value !== null && typeof value === 'object'
    ? '{' +
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item))
          .join(',') +
        '}'
    : JSON.stringify(value);
};
const h = (letter: string) => letter.repeat(64);
const fixture = () => ({
  schema: 'orbis.app-storage-observation.v1',
  appUrn: 'demo:store',
  nonce: h('a'),
  controller: { id: h('b'), imageId: `sha256:${h('c')}`, startedAt: 'fixture-start', definitionSha256: h('d') },
  daemonSha256: h('e'),
  dockerSocket: { device: '1', inode: '22' },
  hostBasePath: '/fixture/app-data',
  hostPath: '/fixture/app-data/store/demo',
  containerPath: '/app-data/store/demo',
  directory: { device: '1', inode: '33', uid: 1000, gid: 1000, mode: 0o775 },
  mountTablesSha256: h('f'),
  controllerNamespace: '1:44',
});
const signed = <T extends object>(value: T) => ({
  ...value,
  bindingSha256: createHash('sha256')
    .update('orbis.app-storage-observation.v1\n' + canonical(value))
    .digest('hex'),
});
const decode = (value: unknown) => decodeAppStorageObservation(value, { appUrn: 'demo:store', nonce: h('a') });

describe('private app storage metadata', () => {
  it('verifies exact app, nonce, derived paths and canonical digest while preserving normal user-owned data', () => {
    const raw = signed(fixture());
    const value = decode(raw);
    expect(value.directory.mode).toBe(0o775);
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.directory)).toBe(true);
    expect(value).not.toBeInstanceOf(AppStorageWitness);
    raw.controller.imageId = `sha256:${h('0')}`;
    expect(value.controller.imageId).toBe(`sha256:${h('c')}`);
  });
  it.each([
    { appUrn: 'other:store' },
    { nonce: h('0') },
    { hostPath: '/fixture/app-data/store/other' },
    { containerPath: '/app-data/store/demo/child' },
    { hostBasePath: '/fixture/../app-data' },
    { controllerNamespace: '1:0' },
    { daemonSha256: 'invalid' },
    { extra: true },
    { directory: { device: '1', inode: '33', uid: -1, gid: 1000, mode: 0o775 } },
    { dockerSocket: { device: '1', inode: '22', path: '/arbitrary' } },
  ])('rejects mismatched or unsupported metadata even with a newly computed digest %#', (change) => {
    expect(() => decode(signed({ ...fixture(), ...change }))).toThrow('could not be verified');
  });
  it('binds optional retained Origin identities without loosening the original observation shape', () => {
    const prior = { id: h('1'), imageId: `sha256:${h('2')}`, startedAt: 'start', finishedAt: 'stop' };
    const observed = decode(signed({ ...fixture(), retainedOriginControllers: [prior] }));
    expect(observed.retainedOriginControllers).toEqual([prior]);
    expect(Object.isFrozen(observed.retainedOriginControllers?.[0])).toBe(true);
    expect(decode(signed(fixture())).retainedOriginControllers).toBeUndefined();
    const changed = { ...prior };
    const nowModified = signed({ ...fixture(), retainedOriginControllers: [changed] });
    changed.finishedAt = 'changed';
    expect(() => decode(nowModified)).toThrow();
    expect(() => decode(signed({ ...fixture(), retainedOriginControllers: [prior, prior] }))).toThrow();
    expect(() => decode(signed({ ...fixture(), retainedOriginControllers: [{ ...prior, id: fixture().controller.id }] }))).toThrow();
    expect(() => decode(signed({ ...fixture(), retainedOriginControllers: [{ ...prior, path: '/arbitrary' }] }))).toThrow();
  });
  it('rejects altered bytes without treating the claimed digest as authority', () => {
    const value = signed(fixture());
    value.directory.inode = '44';
    expect(() => decode(value)).toThrow();
  });
});

describe('app storage identifier compatibility', () => {
  const forApp = (appUrn: string) => {
    const [app, rawStore] = appUrn.split(':');
    const store = rawStore?.replace(/[\r\n\u2028\u2029]+$/g, '');
    return signed({ ...fixture(), appUrn, hostPath: `/fixture/app-data/${store}/${app}`, containerPath: `/app-data/${store}/${app}` });
  };
  it.each([
    'demo:store',
    'demo:_user',
    'demo:_private',
    'Demo:My_store',
    '-demo:store',
    'demo.v1:store-1',
    'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx:store',
    'demo:ssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssss',
  ])('preserves the complete supported identifier %s', (appUrn) => {
    const decoded = decodeAppStorageObservation(forApp(appUrn), { appUrn, nonce: h('a') });
    expect(decoded.appUrn).toBe(appUrn);
    expect(decoded.containerPath).toBe(forApp(appUrn).containerPath);
  });
  it.each([
    '.:store',
    '..:store',
    'demo:..',
    'demo:.store',
    'demo:store/other',
    'demo:store\\other',
    'demo:store:other',
    'demo:/store',
    'demo:store\u0000',
    'demo:\nstore',
    '\u00e9:store',
    'demo:%2e%2e',
    'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx:store',
    'demo:sssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssss',
    'demo:',
    ':store',
    'demo:store\n',
    'demo:store\r',
    'demo:store\r\n',
    'demo:store\u2028',
    'demo:store\u2029',
  ])('rejects traversal, ambiguous or oversized identifiers %s', (appUrn) => {
    expect(() => decodeAppStorageObservation(forApp(appUrn), { appUrn, nonce: h('a') })).toThrow('could not be verified');
  });
});

describe('retained Origin app-data custody', () => {
  const prior = { id: h('1'), imageId: 'sha256:' + h('2'), startedAt: 'initial-start', finishedAt: 'initial-stop' };
  const bind = { Type: 'bind', Source: '/fixture/app-data', Destination: '/app-data', RW: true };

  function inventory(changes: Record<string, unknown> = {}) {
    const current = fixture().controller;
    const rows = [
      { Id: current.id, Image: current.imageId, Config: {}, State: { StartedAt: current.startedAt }, Mounts: [bind] },
      {
        Id: prior.id,
        Name: '/runtipi-origin-prior-' + 'a'.repeat(32),
        Image: prior.imageId,
        Config: {},
        State: {
          StartedAt: prior.startedAt,
          FinishedAt: prior.finishedAt,
          Status: 'exited',
          Pid: 0,
          Running: false,
          Paused: false,
          Restarting: false,
          Dead: false,
        },
        HostConfig: { RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } },
        Mounts: [bind],
        ...changes,
      },
    ];
    return {
      modem: {
        dial: ({ path }: { path: string }, reply: (err: null, value: unknown) => void) => {
          reply(null, path === '/containers/json?' ? rows.map(({ Id }) => ({ Id })) : rows.find(({ Id }) => path === '/containers/' + Id + '/json'));
        },
      },
    } as unknown as Dockerode;
  }

  function verify(docker: Dockerode, proved = true) {
    const raw = proved ? { ...fixture(), retainedOriginControllers: [prior] } : fixture();
    return requireAppStorageOwners(docker, decode(signed(raw)), new Set(), new Set());
  }

  it('allows only the ordinary app-data bind of an authenticated dormant predecessor', async () => {
    await expect(verify(inventory())).resolves.toEqual([]);
    await expect(verify(inventory({ Name: '/runtipi-origin-aborted-' + 'b'.repeat(32) }))).resolves.toEqual([]);
  });

  it('continues to reject an unproved stopped controller with the same name and mounts', async () => {
    await expect(verify(inventory(), false)).rejects.toThrow('App storage ownership');
  });

  it.each([
    { Name: '/external-rollback' },
    { Image: 'sha256:' + h('3') },
    { State: { Status: 'running', Pid: 12, Running: true } },
    { State: { Status: 'exited', Pid: 0, StartedAt: prior.startedAt, FinishedAt: 'changed' } },
    { HostConfig: { RestartPolicy: { Name: 'always', MaximumRetryCount: 0 } } },
    { Mounts: [bind, { ...bind, Destination: '/custom-bind' }] },
    { Mounts: [{ ...bind, Source: '/fixture' }] },
  ])('retains fail-closed checks for unauthorised mounts and changed Docker evidence %#', async (change) => {
    await expect(verify(inventory(change))).rejects.toThrow('App storage ownership');
  });
});
