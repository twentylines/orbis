import { clusterRequest } from './cluster';

export type Outcome = { server: string; message: string; failed: boolean };

async function updateServer({ id, name }: { id: string; name: string }): Promise<Outcome> {
  try {
    const { queued, failed, followed } = await clusterRequest<{ queued: number; failed: number; followed?: true }>(
      `/servers/${encodeURIComponent(id)}/command`,
      'POST',
      { action: 'update-apps' },
    );
    const refused = failed ? ` ${failed} could not be queued.` : '';
    const progress = followed ? 'The Task centre shows how each one ends.' : 'Track completion on this server.';
    return { server: name, message: `${queued} app update${queued === 1 ? '' : 's'} queued.${refused} ${progress}`, failed: failed > 0 };
  } catch (error) {
    return { server: name, message: error instanceof Error ? error.message : 'Update request failed.', failed: true };
  }
}

/** All servers at once, so that a silent one does not hold up the others. Shows every result as soon as it is there. */
export async function updateAppsOn(servers: { id: string; name: string }[], show: (outcomes: Outcome[]) => void) {
  const outcomes: Outcome[] = [];
  await Promise.all(
    servers.map(async (server, index) => {
      outcomes[index] = await updateServer(server);
      show(outcomes.filter(Boolean));
    }),
  );
}
