import { sentinelReason, sentinelRequest } from './sentinel-access';

type Task = { state: 'working' | 'done' | 'failed'; step: string; reason: string | null };
const patience = 15 * 60_000;
const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Waits until Sentinel says how it went and returns why it failed, if it did. Losing the connection meanwhile is expected. */
export async function followTask(taskId: string, onStep: (step: string) => void) {
  const until = Date.now() + patience;
  while (Date.now() < until) {
    try {
      const task = await sentinelRequest<Task>('status', { taskId });
      if (task.state === 'done') return;
      if (task.state === 'failed') return task.reason ?? 'Sentinel could not finish this. Try again.';
      onStep(task.step);
    } catch (error) {
      // Without a reason this comes from the proxy, which can be restarting.
      const reason = sentinelReason(error);
      if ((error as { status?: number }).status === 404 && reason) return reason;
    }
    await pause(1500);
  }
  return 'This takes longer than it should. Restart the server, then try again.';
}
