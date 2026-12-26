import { expect, it, vi } from 'vitest';
import type Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import { awaitedHelpers, hasFinished, hasHelpers, helpersSettled } from './finished-containers';

type Options = { service?: string; needs?: string; policy?: string; state?: object };
const container = ({ service = 'setup', needs = '', policy = 'no', state = {} }: Options = {}) =>
  ({
    Id: service,
    Config: {
      Labels: {
        'io.orbis.umbrel': 'true',
        'com.docker.compose.project': 'demo_store',
        'com.docker.compose.service': service,
        'com.docker.compose.depends_on': needs,
        'runtipi.appurn': 'demo:store',
      },
    },
    HostConfig: { RestartPolicy: { Name: policy } },
    State: { Status: 'exited', Running: false, Paused: false, Restarting: false, Dead: false, ExitCode: 0, ...state },
  }) as unknown as Dockerode.ContainerInspectInfo;
const up = (extra = {}) => ({ Status: 'running', Running: true, ...extra });
const web = (state: object = up(), needs = 'setup:service_completed_successfully:false,db:service_healthy:true') =>
  container({ service: 'web', policy: 'unless-stopped', needs, state });

it('recognises only helpers that ended well and that Docker leaves alone', () => {
  const awaited = awaitedHelpers([web().Config.Labels, undefined]);
  expect([...awaited]).toEqual(['demo_store/setup']);
  const alone = awaitedHelpers([{ ...web().Config.Labels, 'io.orbis.umbrel': 'false' }]);
  expect(hasFinished(container(), awaited)).toBe(true);
  expect(hasFinished(container({ policy: '' }), awaited)).toBe(true);
  expect(hasFinished(container({ policy: 'on-failure' }), awaited)).toBe(true);
  // An app that was stopped, or that Docker did not start again after a reboot, is not a helper.
  for (const policy of ['', 'no', 'on-failure']) expect(hasFinished(container({ policy }), alone)).toBe(false);
  for (const policy of ['unless-stopped', 'always']) for (const set of [alone, awaited]) expect(hasFinished(container({ policy }), set)).toBe(false);
  for (const state of [{ ExitCode: 1 }, { OOMKilled: true }, { Status: 'created' }, { Status: 'restarting', Running: true, Restarting: true }, up()])
    expect(hasFinished(container({ state }), awaited)).toBe(false);
});

it('recognises pre-label Umbrel helpers only in the matching managed project and service namespace', () => {
  const prefix = 'umbrel_d42269c90e6f4616f4e6_';
  const labels = {
    'runtipi.managed': 'true',
    'runtipi.appurn': 'affine:hist',
    'com.docker.compose.project': 'affine_hist',
    'com.docker.compose.service': `${prefix}web`,
    'com.docker.compose.depends_on': `${prefix}migration:service_completed_successfully:false,other:service_completed_successfully:false`,
  };
  expect([...awaitedHelpers([labels])]).toEqual([`affine_hist/${prefix}migration`]);
  const changes: Record<string, string>[] = [
    { 'runtipi.managed': 'false' },
    { 'io.orbis.umbrel': 'false' },
    { 'com.docker.compose.project': 'other_hist' },
    { 'com.docker.compose.service': 'web' },
    { 'runtipi.appurn': 'other:hist', 'com.docker.compose.project': 'other_hist' },
  ];
  for (const change of changes) expect(awaitedHelpers([{ ...labels, ...change }]).size).toBe(0);
});

it('finds helpers in a Compose file', () => {
  const db = { restart: 'unless-stopped' };
  expect(hasHelpers({ services: { db, web: { ...db, depends_on: { db: { condition: 'service_healthy' } } } } })).toBe(false);
  const services = { db, web: { ...db, depends_on: { db: { condition: 'service_completed_successfully' } } } };
  expect(hasHelpers({ services })).toBe(false);
  expect(hasHelpers({ services, 'x-orbis-umbrel': {} })).toBe(true);
  expect(hasHelpers({ services: { db, setup: { restart: 'no' } } })).toBe(false);
});

const engine = (...rounds: Dockerode.ContainerInspectInfo[][]) => {
  let current = rounds[0] ?? [];
  const listContainers = vi.fn(async () => {
    current = rounds.shift() ?? current;
    return current.map(({ Id, Config }) => ({ Id, Labels: Config.Labels }));
  });
  return { listContainers, getContainer: (id: string) => ({ inspect: async () => current.find(({ Id }) => Id === id) }) } as unknown as Dockerode;
};
const settled = (docker: Dockerode, composeFailed = true, limit = 5000, active?: string[]) =>
  helpersSettled('demo:store' as AppUrn, { active, composeFailed }, docker, limit);

it('waits for the rest of an app after a helper ended', async () => {
  const starting = web(up({ Health: { Status: 'starting' } }));
  const docker = engine([container(), starting], [container(), web(up({ Health: { Status: 'healthy' } }))]);
  expect(await settled(docker)).toBe(true);
  expect(docker.listContainers).toHaveBeenCalledTimes(2);
  expect(await settled(engine([container(), starting]), true, 0)).toBe(false);
});

it.each([
  ['a failed helper', [container({ state: { ExitCode: 1 } }), web()]],
  ['a failed helper beside a finished one', [container(), container({ service: 'seed', state: { ExitCode: 1 } }), web()]],
  ['an unhealthy app', [container(), web(up({ Health: { Status: 'unhealthy' } }))]],
  ['an app that never started', [container(), web({ Status: 'created' })]],
  ['nothing left running', [container()]],
])('keeps the failure of Compose with %s', async (_name, containers) => {
  expect(await settled(engine(containers))).toBe(false);
});

it('keeps every failure of an app whose helper did not end, and ignores services that are switched off', async () => {
  expect(await settled(engine([web()]))).toBe(false);
  expect(await settled(engine([container({ state: up() }), web()]), false)).toBe(true);
  const extra = container({ service: 'extra', state: { Status: 'created' } });
  expect(await settled(engine([container(), web(), extra]), true, 0, ['setup', 'web'])).toBe(true);
});
