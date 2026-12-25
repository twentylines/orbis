import { sentinelRequest } from './sentinel-access';

type Task = { state: 'working' | 'done' | 'failed'; step: string; reason: string | null };
const patience = 15 * 60_000;
const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const healthy = () =>
  fetch('/api/health', { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(3500) }).then(
    (response) => response.ok && !response.headers.has('X-Orbis-Console'),
    () => false,
  );

/** Waits until Sentinel is done and returns why it failed, if it did. Losing the connection meanwhile is expected. */
export async function followTask(taskId: string, onStep: (step: string) => void) {
  const until = Date.now() + patience;
  while (Date.now() < until) {
    try {
      const task = await sentinelRequest<Task>('status', { taskId });
      if (task.state === 'done') return;
      if (task.state === 'failed') return task.reason ?? 'Sentinel could not finish this. Try again.';
      onStep(task.step);
    } catch (error) {
      if ((error as { status?: number }).status === 404)
        return (await healthy()) ? undefined : 'Sentinel started again before this was finished. Check the system status, then try again.';
    }
    await pause(1500);
  }
  return 'This takes longer than it should. Restart the server, then try again.';
}
