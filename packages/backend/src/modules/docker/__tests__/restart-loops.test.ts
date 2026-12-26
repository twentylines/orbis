import { describe, expect, it } from 'vitest';
import type Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import { keepsRunning, neverRuns, settles } from '../restart-loops';

const urn = 'demo:store' as AppUrn;
type State = { RestartCount: number; Running?: boolean; Restarting?: boolean; ExitCode?: number; age?: number };

const dockerWith = (...looks: State[][]) => {
  let look = 0;
  return {
    listContainers: async () => {
      const now = looks[Math.min(look++, looks.length - 1)] ?? [];
      return now.map((_, Id) => ({ Id: `${look - 1}:${Id}`, Labels: { 'runtipi.appurn': urn } }));
    },
    getContainer: (id: string) => ({
      inspect: async () => {
        const [at = 0, index = 0] = id.split(':').map(Number);
        const { RestartCount, age = 0, ...state } = looks[Math.min(at, looks.length - 1)]?.[index] ?? { RestartCount: 0 };
        const StartedAt = new Date(Date.now() - age).toISOString();
        return { RestartCount, State: { Running: false, Restarting: false, ExitCode: 0, StartedAt, ...state } };
      },
    }),
  } as unknown as Dockerode;
};

describe('restart loops', () => {
  it('does not wait for an app that runs', async () => {
    expect(await keepsRunning(dockerWith([{ RestartCount: 0, Running: true }]), urn, 60_000)).toBe(true);
  });
  it('gives an app time to find its database', async () => {
    const docker = dockerWith(
      [
        { RestartCount: 3, Restarting: true, ExitCode: 1 },
        { RestartCount: 0, Running: true },
      ],
      [
        { RestartCount: 4, Running: true, age: 500 },
        { RestartCount: 0, Running: true },
      ],
      [
        { RestartCount: 4, Running: true, age: 20_000 },
        { RestartCount: 0, Running: true },
      ],
    );
    expect(await keepsRunning(docker, urn, 1)).toBe(true);
  });
  it('notices an app that stops after every start', async () => {
    expect(await keepsRunning(dockerWith([{ RestartCount: 2, Restarting: true }], [{ RestartCount: 7, Restarting: true }]), urn, 1)).toBe(false);
  });
  it('knows it after the containers were stopped, but never of a task that finished in the end', async () => {
    expect(await neverRuns(dockerWith([{ RestartCount: 8, ExitCode: 37 }]), urn)).toBe(true);
    expect(
      await neverRuns(
        dockerWith([
          { RestartCount: 12, ExitCode: 0 },
          { RestartCount: 0, Running: true },
        ]),
        urn,
      ),
    ).toBe(false);
    expect(await neverRuns(dockerWith([{ RestartCount: 8, Running: true, age: 1000 }]), urn)).toBe(false);
  });
});

describe('a slow first start', () => {
  type Part = { status?: string; health?: string; restarts?: number; age?: number; exit?: number };
  const part = ({ status = 'running', health, restarts = 0, age = 60_000, exit = 0 }: Part) => ({
    RestartCount: restarts,
    Config: { Labels: { 'runtipi.appurn': urn } },
    HostConfig: { RestartPolicy: { Name: 'unless-stopped' } },
    State: {
      Status: status,
      Running: ['running', 'restarting'].includes(status),
      Restarting: status === 'restarting',
      Paused: status === 'paused',
      ExitCode: exit,
      StartedAt: new Date(Date.now() - age).toISOString(),
      ...(health && { Health: { Status: health } }),
    },
  });
  const over = (...looks: Part[][]) => {
    let look = -1;
    const now = () => looks[Math.min(look, looks.length - 1)] ?? [];
    return {
      listContainers: async () => {
        look++;
        return now().map((_, Id) => ({ Id: String(Id), Labels: { 'runtipi.appurn': urn } }));
      },
      getContainer: (id: string) => ({ inspect: async () => part(now()[Number(id)] ?? {}) }),
    } as unknown as Dockerode;
  };
  const quick = { every: 1, limit: 400, patience: 20 };

  it('waits for an app that crashed until its database was there', async () => {
    const docker = over(
      [{ restarts: 2, age: 300, health: 'starting' }, { health: 'starting' }],
      [{ restarts: 3, status: 'restarting', exit: 1 }, { health: 'healthy' }],
      [{ restarts: 3, age: 20_000, health: 'unhealthy' }, { health: 'healthy' }],
      [{ restarts: 3, age: 20_000, health: 'healthy' }, { health: 'healthy' }],
    );
    expect(await settles(urn, docker, quick)).toBe('running');
  });
  it('says when Compose left a part out', async () => {
    expect(await settles(urn, over([{ health: 'starting' }, { status: 'created' }], [{ health: 'healthy' }, { status: 'created' }]), quick)).toBe(
      'partly',
    );
  });
  it.each<[string, Part[]]>([
    ['nothing is there', []],
    ['nothing was started', [{ status: 'created' }]],
    ['a part ended for good', [{ status: 'exited', exit: 1 }, {}]],
    ['a part crashes for ever', [{ status: 'restarting', restarts: 10, exit: 1 }, {}]],
    ['a part stays unhealthy', [{ health: 'unhealthy' }]],
    ['a part never gets ready', [{ health: 'starting' }]],
  ])('gives up when %s', async (_name, parts) => {
    expect(await settles(urn, over(parts), quick)).toBe(false);
  });
});
