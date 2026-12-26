import { enterBackupMutation } from '@/common/backup-maintenance';
import { isRecord } from '@/common/values';
import { ToolError } from '../agent-access/agent-input';
import { HostProblem, powerRequest } from './assistant-host';

export const powerActions = {
  suspend_orbis: {
    action: 'suspend',
    title: 'Suspend Orbis',
    effect: 'The dashboard sleeps. Apps keep running.',
    resume: 'Open Orbis in a browser or run orbis on the server to wake it.',
  },
  restart_orbis: {
    action: 'restart',
    title: 'Restart Orbis',
    effect: 'The dashboard restarts. Apps and the server keep running.',
    resume: 'Reopen Orbis when the dashboard returns.',
  },
  shutdown_orbis: {
    action: 'shutdown',
    title: 'Shut down Orbis',
    effect: 'Orbis, the proxy and Sentinel stop. Apps keep running, but Orbis addresses stop working.',
    resume: 'Run orbis on the server to start it again.',
  },
  suspend_server: {
    action: 'sleep',
    title: 'Suspend the server',
    effect: 'The whole server sleeps. Orbis and all apps become unavailable.',
    resume: 'Wake the machine with its power button or a configured wake method. Then reopen Orbis.',
  },
  restart_server: {
    action: 'reboot',
    title: 'Restart the server',
    effect: 'Orbis and all apps stop while the server restarts.',
    resume: 'Reopen Orbis when the server is back.',
  },
  shutdown_server: {
    action: 'poweroff',
    title: 'Shut down the server',
    effect: 'The server, Orbis and all apps stop.',
    resume: 'Turn the machine on separately, then reopen Orbis.',
  },
} as const;
export function isPower(name: string): name is keyof typeof powerActions {
  return Object.hasOwn(powerActions, name);
}
export const powerPlan = () => ({ effects: [], targets: [] });

export async function sendPower(tool: keyof typeof powerActions, plan: unknown, signal: AbortSignal) {
  const { action } = powerActions[tool];
  const release = enterBackupMutation('Assistant power request');
  const refused = (text: string) => ({ isError: true, content: [{ text }] });
  if (!release) return refused('Orbis is finishing another operation. Try again shortly.');
  try {
    const receipt = await powerRequest(action === 'reboot' ? { action, planId: plan } : { action }, signal);
    if (
      !isRecord(receipt) ||
      typeof receipt.jobId !== 'string' ||
      !receipt.jobId ||
      (action === 'reboot' ? receipt.state !== 'restarting' || receipt.jobId !== plan : receipt.state !== 'accepted' || receipt.action !== action)
    )
      throw new ToolError('The Host did not confirm the request. Check the server before trying again.');
    return { isError: false, content: [{ text: JSON.stringify(receipt) }] };
  } catch (error) {
    if (error instanceof HostProblem && error.refused) return refused(error.message);
    throw error;
  } finally {
    release();
  }
}
