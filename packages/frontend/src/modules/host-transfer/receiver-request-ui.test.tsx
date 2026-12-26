import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { appContextQueryKey, userContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { UserContextProvider } from '@/context/user-context';
import { AppContextProvider } from '@/context/app-context';
import { DesktopTaskLink } from '@/desktop/desktop-task-link';
import {
  ReceiverRequestProvider,
  RestoreRequestsContext,
  emptyRestoreRequests,
  pendingRestoreRequests,
  requestPollingAllowed,
  restoreRequestPresentation,
  RestoreRequestNoticeState,
} from './receiver-request-context';
import { type OutgoingRestoreRequest, RestoreRequestApiError } from './receiver-request-api';
import { ReceiverRequestWizard, receiverRequestHoldsWindow } from './receiver-request-wizard';
import { SourceRestoreRequests } from './source-restore-requests';
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const incoming = {
  version: 2 as const,
  id,
  digits: '482913',
  message: 'Waiting.',
  status: 'awaiting-approval' as const,
  expiresAt: Date.now() + 60000,
  totalBytes: null,
  completedBytes: 0,
};
const snapshot = { ...emptyRestoreRequests, incoming: [incoming] };
const context = { authority: {}, snapshot, pendingCount: 1, available: true, error: null, refresh: () => {}, remember: () => {}, review: () => {} };
function render(child: React.ReactNode, provider = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(appContextQueryKey(), { user: { id: 7, username: 'operator', operator: true }, userSettings: { domain: 'orbis.home.arpa' } });
  client.setQueryData(userContextQueryKey(), { isLoggedIn: true });
  client.setQueryData(['tasks'], { tasks: [] });
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <UserContextProvider>
            <AppContextProvider>
              {provider ? (
                <ReceiverRequestProvider>{child}</ReceiverRequestProvider>
              ) : (
                <RestoreRequestsContext.Provider value={context}>{child}</RestoreRequestsContext.Provider>
              )}
            </AppContextProvider>
          </UserContextProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}
const outgoing = (status: OutgoingRestoreRequest['status'], values: Partial<OutgoingRestoreRequest> = {}): OutgoingRestoreRequest => ({
  version: 2,
  id,
  importId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  sourceOrigin: 'http://192.168.1.30',
  digits: '482913',
  status,
  expiresAt: Date.now() + 60_000,
  totalBytes: null,
  completedBytes: 0,
  message: 'The old server refused the digits.',
  requiresReview: true,
  ...values,
});
const wizard = (...jobs: OutgoingRestoreRequest[]) =>
  render(
    <RestoreRequestsContext.Provider value={{ ...context, snapshot: { ...emptyRestoreRequests, outgoing: jobs } }}>
      <ReceiverRequestWizard />
    </RestoreRequestsContext.Provider>,
  );
test('a move starts with an address and a password, without certificates or codes', () => {
  const markup = wizard();
  expect(markup).toContain('Address of the old server');
  expect(markup).toContain('name="password"');
  expect(markup).toContain('Connect');
  for (const gone of ['HTTPS', 'ertificate', 'ingerprint', 'type="checkbox"']) expect(markup).not.toContain(gone);
});
test('a move that is still running is taken up again and shows the number to compare', () => {
  const markup = wizard(outgoing('awaiting-source-approval'));
  expect(markup).toContain('aria-label="Number 4 8 2 9 1 3"');
  expect(markup).toContain('Open Orbis on 192.168.1.30.');
  expect(markup).not.toContain('name="password"');
  expect(markup).toContain('>Cancel</button>');
});
test('what already arrived can be continued until it expires', () => {
  const done = { totalBytes: 52, completedBytes: 52, encryption: 'source-account-password' as const };
  expect(wizard(outgoing('complete', done))).toContain('Already copied from 192.168.1.30');
  expect(wizard(outgoing('complete', { ...done, expiresAt: 1 }))).not.toContain('Already copied');
});
test('one pending request is one normal task badge and real review row, never a duplicate unread alert', () => {
  const markup = render(
    <>
      <DesktopTaskLink />
      <SourceRestoreRequests />
    </>,
  );
  expect(markup).toContain('1 pending restore request');
  expect(markup).toContain('>1</span>');
  expect(markup).not.toContain('data-alert="true"');
  expect(markup).toContain('A new server is waiting for you');
  expect(markup).toContain('>Look</button>');
});
test('source requests have no empty setup card', () => {
  const markup = render(
    <RestoreRequestsContext.Provider value={{ ...context, snapshot: emptyRestoreRequests, pendingCount: 0 }}>
      <SourceRestoreRequests />
    </RestoreRequestsContext.Provider>,
  );
  expect(markup).toBe('');
});
test('ordinary private HTTP without browser crypto can mount the global provider and keeps navigation', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
  try {
    expect(render(<span>Navigation remains available</span>, true)).toContain('Navigation remains available');
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else Reflect.deleteProperty(globalThis, 'crypto');
  }
});
test('one visible operator query stops on unsupported API/auth failures and source expiry is not a UI timer grant', () => {
  for (const status of [401, 403, 404]) expect(requestPollingAllowed(true, true, new RestoreRequestApiError(status))).toBe(false);
  expect(requestPollingAllowed(false, true, null)).toBe(false);
  expect(requestPollingAllowed(true, false, null)).toBe(false);
  expect(requestPollingAllowed(true, true, null)).toBe(true);
  expect(pendingRestoreRequests({ ...snapshot, incoming: [{ ...incoming, expiresAt: 1 }] })).toHaveLength(0);
  const source = readFileSync(new URL('./receiver-request-context.tsx', import.meta.url), 'utf8');
  expect(source.match(/useQuery\(/g)).toHaveLength(1);
  for (const boundary of ['sessionIdentity', 'user?.id', 'user?.username', 'user?.operator', 'window.location.origin'])
    expect(source).toContain(boundary);
  expect(source).not.toContain('crypto.');
});

test.each([401, 403, 404, 503])('successful cached requests followed by %s withhold counts/rows and dismiss the old notice', (status) => {
  const notice = new RestoreRequestNoticeState();
  const before = restoreRequestPresentation(snapshot, true, false);
  expect(before.pending).toHaveLength(1);
  expect(notice.update(before.snapshot, true).request?.id).toBe(id);
  expect(notice.update(before.snapshot, true).request).toBeUndefined();
  const failure = restoreRequestPresentation(snapshot, true, true);
  expect(failure.snapshot.incoming).toEqual([]);
  expect(failure.pending).toHaveLength(0);
  expect(notice.update(failure.snapshot, false)).toEqual({ dismiss: true, request: undefined });
  expect(notice.size).toBe(0);
  const markup = render(
    <RestoreRequestsContext.Provider value={{ ...context, snapshot: failure.snapshot, pendingCount: failure.pending.length, available: false }}>
      <DesktopTaskLink />
      <SourceRestoreRequests />
    </RestoreRequestsContext.Provider>,
  );
  expect(markup).not.toContain('pending restore request');
  expect(markup).not.toContain('>Look</button>');
  expect(markup).not.toContain('desktop-task-count');
  expect(requestPollingAllowed(true, true, new RestoreRequestApiError(status))).toBe(status === 503);
  expect(notice.update(before.snapshot, true).request?.id).toBe(id);
});
test('seen request IDs are bounded by current records and notices use a real aligned button', () => {
  const notice = new RestoreRequestNoticeState();
  for (let batch = 0; batch < 50; batch++) {
    const records = Array.from({ length: 16 }, (_, index) => ({ ...incoming, id: `${batch}:${index}` }));
    notice.update({ ...snapshot, incoming: records }, true);
    expect(notice.size).toBe(16);
  }
  notice.update(emptyRestoreRequests, true);
  expect(notice.size).toBe(0);
  const source = readFileSync(new URL('./receiver-request-context.tsx', import.meta.url), 'utf8');
  expect(source).toContain('variant="outline"');
  const css = readFileSync(new URL('./receiver-request-panel.css', import.meta.url), 'utf8');
  expect(css).toContain('justify-content: center');
  expect(css).toContain('min-height: 44px');
});

test('a server that stopped answering releases the window and shows no password field', () => {
  const waiting = outgoing('awaiting-source-approval');
  expect(receiverRequestHoldsWindow(waiting, false, true)).toBe(true);
  expect(receiverRequestHoldsWindow(waiting, true, false)).toBe(false);
  expect(receiverRequestHoldsWindow(outgoing('failed'), false, true)).toBe(false);
  const markup = render(
    <RestoreRequestsContext.Provider value={{ ...context, snapshot: emptyRestoreRequests, pendingCount: 0, available: false }}>
      <ReceiverRequestWizard />
    </RestoreRequestsContext.Provider>,
  );
  expect(markup).toContain('>Close</button>');
  expect(markup).not.toContain('name="password"');
});
