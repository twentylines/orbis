import { castAppUrn } from '@/common/helpers/app-helpers';
import type Dockerode from 'dockerode';
import { expect, it, vi } from 'vitest';
import { stopAppContainers } from './app-containers';

const urn = castAppUrn('notes:store');
const app = (State: string) => [{ Id: 'notes', State, Labels: { 'runtipi.appurn': urn } }];

function engine() {
  const stop = vi.fn().mockResolvedValue(undefined);
  const listContainers = vi.fn().mockResolvedValue(app('running'));
  const docker = { listContainers, getContainer: () => ({ stop }) } as unknown as Dockerode;
  return { docker, listContainers, stop };
}

it('waits for Docker to report the exit after stop has returned', async () => {
  const { docker, listContainers, stop } = engine();
  listContainers.mockResolvedValueOnce(app('running')).mockResolvedValueOnce(app('running')).mockResolvedValue(app('exited'));
  await stopAppContainers(docker, urn);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(listContainers).toHaveBeenCalledTimes(3);
});

it('refuses to continue if a container remains active', async () => {
  const { docker, stop } = engine();
  await expect(stopAppContainers(docker, urn)).rejects.toThrow('Docker did not stop all containers');
  expect(stop).toHaveBeenCalledTimes(1);
});
