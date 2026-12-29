import { randomUUID } from 'node:crypto';
import type Dockerode from 'dockerode';
import { cleanPreviousInstall, reviewPreviousInstall } from '../app-containers';
import { expect, it, vi } from 'vitest';
import type { AppUrn } from '@runtipi/common/types';
import { nextPort, overlaps, portConflict, publishedPorts, reason, type Listener } from '../published-ports';
import { portInUse } from '../docker.service';
const urn = 'demo:store' as AppUrn;
const tcp = { protocol: 'tcp', address: '0.0.0.0', port: 8080 };
const stub = { protocol: 'udp', port: 53, address: '127.0.0.53', stub: true };
it('distinguishes family, address and protocol, including ranges and host services', () => {
  const ports = publishedPorts({
    services: {
      web: { ports: ['127.0.0.1:8080-8085:80-85', '[::1]:9000:80/udp', 80, { target: 25, published: '2525' }] },
      host: { network_mode: 'host', expose: ['53/udp'] },
      off: { ports: ['82:82'] },
    },
    'x-orbis-fresh-active-services': ['web', 'host'],
  });
  expect(ports).toHaveLength(4);
  const conflict = (change: Partial<Listener>) => portConflict(urn, ports, [{ ...tcp, ...change }]).holder;
  expect(conflict({ port: 8084 })).toBeDefined();
  expect(conflict({ port: 8084, address: '10.0.0.4' })).toBeUndefined();
  expect(conflict({ port: 9000, protocol: 'udp' })).toBeUndefined();
  expect(conflict({ port: 9000, protocol: 'udp', address: '::' })).toBeDefined();
  expect(portConflict(urn, ports, [stub])).toEqual({ holder: undefined });
  expect(portConflict(urn, [{ ...tcp, port: 53 }], [{ ...tcp, port: 53 }]).holder).toBeDefined();
});
it('excludes only the owning project and chooses a free ordinary port', async () => {
  const owner = { app: urn, project: 'demo_store', program: 'demo' };
  expect(portConflict(urn, [tcp], [{ ...tcp, owner }]).holder).toBeUndefined();
  const other = { ...tcp, owner: { ...owner, app: 'jellyfin:other' } };
  expect(portConflict(urn, [tcp], [other]).holder).toBe(other);
  expect(await reason(other, async () => 'Jellyfin')).toBe('Port 8080 is used by Jellyfin.');
  expect(nextPort(8080, [{ ...tcp, port: 8082 }], [{ ...tcp, port: 8081 }])).toBe(8083);
  expect(nextPort(53, [], [])).toBeUndefined();
});
it.each([
  'failed to bind host port 0.0.0.0:53/tcp: address already in use',
  'listen udp6 [::]:53: bind: address already in use',
  'Bind for 0.0.0.0:53 failed: port is already allocated',
])('explains a late port refusal %s', (text) => expect(portInUse(text)).toBe('Port 53 is already in use.'));

it('respects host network service declarations and pending ranges', () => {
  const ports = publishedPorts({ services: { host: { network_mode: 'host', 'x-orbis-host-ports': ['9000'] } } });
  expect(ports.map((port) => port.port)).toEqual([9000]);
  expect(nextPort(8080, [], [{ ...tcp, port: 8081, end: 8084 }])).toBe(8085);
});

it('removes only a previous Orbis install, never its volumes or a matching foreign project', async () => {
  const labels = {
    'com.docker.compose.project': 'demo_store',
    'runtipi.managed': 'true',
    'runtipi.appurn': urn,
    'io.orbis.app-update.stage': randomUUID(),
  };
  const remove = vi.fn().mockResolvedValue(undefined);
  let mixed = false;
  const docker = {
    listContainers: async () =>
      [
        labels,
        { ...labels, 'runtipi.appurn': 'other:store' },
        { ...labels, 'io.orbis.app-update.stage': '' },
        { 'com.docker.compose.project': 'demo_store' },
        { ...labels, case: 'running' },
        { ...labels, case: 'written' },
        { ...labels, case: 'restarting' },
      ]
        .slice(0, mixed ? undefined : 1)
        .map((Labels, Id) => ({
          Labels,
          Id: String(Id).repeat(64),
          Names: ['/demo_store-app-1'],
          State: ['created', 'created', 'created', 'created', 'running', 'exited', 'restarting'][Id],
          SizeRw: Id === 5 ? 9 : 0,
        })),
    getContainer: vi.fn(() => ({ remove })),
  };
  const verify = vi.fn().mockRejectedValueOnce(new Error('ownership lost')).mockResolvedValue(undefined);
  const reviewed = await reviewPreviousInstall(docker as unknown as Dockerode, urn);
  expect(reviewed?.names).toEqual(['demo_store-app-1']);
  const clear = () => cleanPreviousInstall(docker as unknown as Dockerode, urn, verify, reviewed?.revision);
  await expect(clear()).rejects.toThrow('ownership lost');
  expect(remove).not.toHaveBeenCalled();
  await clear();
  expect(docker.getContainer.mock.calls).toEqual([['0'.repeat(64)]]);
  expect(remove.mock.calls).toEqual([[{ force: false, v: false }]]);
  await expect(cleanPreviousInstall(docker as unknown as Dockerode, urn, verify, 'wrong')).rejects.toThrow();
  await expect(cleanPreviousInstall(docker as unknown as Dockerode, urn, verify, 'none')).rejects.toThrow();
  mixed = true;
  await expect(clear()).rejects.toThrow('Existing containers');
  expect(remove).toHaveBeenCalledOnce();
  docker.getContainer.mockClear();
  remove.mockClear();
  verify.mockClear();
  await cleanPreviousInstall(docker as unknown as Dockerode, urn, verify);
  expect(verify).toHaveBeenCalledTimes(4);
  expect(docker.getContainer.mock.calls).toEqual(['0', '4', '5', '6'].map((id) => [id.repeat(64)]));
  expect(remove.mock.calls).toEqual(Array(4).fill([{ force: true, v: false }]));
});

it('handles dual stack and canonical addresses without inventing host sidecar ports', () => {
  expect(nextPort(80, [], [])).toBe(1024);
  expect(overlaps({ ...tcp, address: '::' }, { ...tcp, address: '192.0.2.1' })).toBe(true);
  expect(overlaps({ ...tcp, address: '2001:0db8::1' }, { ...tcp, address: '2001:db8::1' })).toBe(true);
  expect(publishedPorts({ services: { metrics: { network_mode: 'host' } } })).toEqual([]);
});

it('does not guess the port of an app that the user put on the host network', () => {
  const changed = { network_mode: 'host', ports: [], labels: { 'orbis.web-port': '80' } };
  expect(publishedPorts({ services: { adguard: changed } })).toEqual([]);
});
