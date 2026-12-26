import type { HostUpdateStatus } from './host-updates.service';

export const busyHost = new Set(['queued', 'running', 'recovering', 'interrupted']);

/** This Orbis runs well and no update is still going on or being taken back. */
export const isSettled = (status: HostUpdateStatus) =>
  status.available &&
  !!status.enrolled &&
  !!status.imageMatches &&
  status.coreState === 'running' &&
  status.coreHealth === 'healthy' &&
  status.currentTag === process.env.ORBIS_VERSION &&
  !busyHost.has(status.job?.state ?? '');
