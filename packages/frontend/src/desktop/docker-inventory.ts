import type { DockerApp, DockerApps } from '@runtipi/common/schemas';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { selectLibraryApps, type LibraryFilters } from './app-library';

export const dockerAppsKey = ['docker-apps'] as const;

export async function readDocker<T>(url: string, signal: AbortSignal, init?: RequestInit): Promise<T> {
  const response = await dashboardFetch(url, { ...init, credentials: 'include', signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Docker apps could not be loaded. Refresh to try again.');
  return response.json();
}

export const dockerInventory = {
  queryKey: dockerAppsKey,
  queryFn: ({ signal }: { signal: AbortSignal }) => readDocker<DockerApps>('/api/docker-apps', signal),
  staleTime: 10000,
};

export function selectDockerApps(apps: DockerApp[], filters: LibraryFilters) {
  return selectLibraryApps(
    apps.map((entry) => ({
      key: entry.id,
      name: entry.name,
      searchText: ['docker', ...entry.containers.flatMap(({ name, service, image }) => [name, service, image])].join(' '),
      entry,
    })),
    filters,
    {},
  );
}

export function dockerStatus(app: DockerApp) {
  if (app.containers.some((c) => c.state === 'restarting')) return 'Restarting';
  if (app.containers.some((c) => c.state === 'paused')) return 'Paused';
  if (!app.running) return 'Stopped';
  return app.running === app.containers.length ? 'Running' : `${app.running} running`;
}

export function dockerCardId(id: string) {
  return `docker-${encodeURIComponent(id)}`;
}

export function revealDockerCard(hash: string) {
  if (!hash.startsWith('#docker-')) return;
  const card = document.getElementById(hash.slice(1));
  card?.focus({ preventScroll: true });
  card?.scrollIntoView({ block: 'center', behavior: 'instant' });
}
