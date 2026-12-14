import { userContext, type UserContextDto } from '@/api-client';

// Parent and child loaders share the router's request lifetime, never another navigation's credentials.
const requests = new WeakMap<AbortSignal, Promise<{ data?: UserContextDto }>>();
// A cold visit to / redirects to a second router request. Transfer only
// anonymous data to that exact destination, at most once.
let anonymousRedirect: { path: string; data: UserContextDto; at: number } | undefined;
export function prepareAuthRedirect(data: UserContextDto) {
  const path = data.isConfigured ? '/login' : '/register';
  if (!data.isLoggedIn) anonymousRedirect = { path, data, at: Date.now() };
  return path;
}
export function routeSession({ signal, url }: Request) {
  let pending = requests.get(signal);
  if (!pending) {
    const handoff = anonymousRedirect;
    anonymousRedirect = undefined;
    pending =
      handoff && new URL(url).pathname === handoff.path && Date.now() - handoff.at < 2000
        ? Promise.resolve({ data: handoff.data })
        : userContext({ signal });
    requests.set(signal, pending);
  }
  return pending;
}

export type SessionSeed = { data: UserContextDto; at: number };
