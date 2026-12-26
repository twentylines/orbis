import { describe, expect, it } from 'vitest';
import type Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import { keepsRunning, neverRuns } from '../restart-loops';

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
