import type { QueryClient } from '@tanstack/react-query';
import { appContext, type UserContextDto } from '@/api-client';
import { appContextQueryKey, getInstalledAppsOptions, getLinksOptions, userContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import type { SessionSeed } from './route-session';
import { createAppQueryClient } from './query-client';

type PreparedStartup = {
  client: QueryClient;
  session: UserContextDto;
  at: number;
};

let prepared: PreparedStartup | undefined;

export function clearStartupData() {
  const previous = prepared;
  prepared = undefined;
  if (previous) {
    void previous.client.cancelQueries();
    previous.client.clear();
  }
}

// React holds content back for 300 ms after a Suspense fallback, so the first page prefetches its data before rendering.
export async function prepareStartupData(session: UserContextDto, pathname: string, signal?: AbortSignal) {
  clearStartupData();
  if (!session.isLoggedIn || signal?.aborted) return;
  const client = createAppQueryClient();
  client.setQueryData(userContextQueryKey(), session);
  const work: Promise<unknown>[] = [
    client.prefetchQuery({
      queryKey: appContextQueryKey(),
      queryFn: async ({ signal: querySignal }) =>
        (await appContext({ headers: { 'X-Orbis-Context': 'desktop' }, signal: querySignal, throwOnError: true })).data,
    }),
  ];
  if (/^\/apps\/?$/.test(pathname)) {
    work.push(client.prefetchQuery(getInstalledAppsOptions()), client.prefetchQuery(getLinksOptions()));
  }
  const abort = () => {
    void client.cancelQueries();
  };
  signal?.addEventListener('abort', abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(work),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
  if (signal?.aborted) {
    void client.cancelQueries();
    client.clear();
    return;
  }
  client.removeQueries({ predicate: (query) => query.state.status === 'error' });
  prepared = { client, session, at: Date.now() };
}

export function takeStartupClient(initialSession?: SessionSeed) {
  const candidate = prepared;
  prepared = undefined;
  if (!candidate) return undefined;
  if (!initialSession || !initialSession.data.isLoggedIn || candidate.session !== initialSession.data || Date.now() - candidate.at >= 5000) {
    void candidate.client.cancelQueries();
    candidate.client.clear();
    return undefined;
  }
  return candidate.client;
}
