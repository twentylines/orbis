import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { createMemoryRouter, Link, Outlet, RouterProvider, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConfirmationDialog } from './confirmation';
import { useCustomAppMotion, useLeaveQuestion } from './custom-app-motion';

const animate = vi.fn(() => ({ cancel: vi.fn(), finished: Promise.resolve() }));
beforeEach(() => {
  animate.mockClear();
  Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: animate });
});
afterEach(() => {
  Reflect.deleteProperty(Element.prototype, 'animate');
  delete document.documentElement.dataset.orbisMotion;
});

function Shell() {
  const surface = useRef<HTMLElement>(null);
  const { pathname } = useLocation();
  useCustomAppMotion(pathname, surface);
  return (
    <main ref={surface}>
      <div className="desktop-window-content">
        <Outlet />
      </div>
      <Link to="/dashboard">Bar</Link>
      <ConfirmationDialog />
    </main>
  );
}
function Draft() {
  const [answer, setAnswer] = useState<string | false | null>('Leave without adding this app?');
  useLeaveQuestion(() => answer);
  return (
    <>
      <input aria-label="name" />
      <Link to="/apps">Crumb</Link>
      <button type="button" onClick={() => setAnswer(false)}>
        Add
      </button>
      <button type="button" onClick={() => setAnswer(null)}>
        Added
      </button>
    </>
  );
}
function open(address = '/apps/create') {
  const router = createMemoryRouter(
    [
      {
        element: <Shell />,
        children: [
          { path: '/apps', element: <p>Library</p> },
          { path: '/dashboard', element: <p>Home</p> },
          { path: '/apps/create', element: <Draft /> },
        ],
      },
    ],
    { initialEntries: ['/apps', address], initialIndex: 1 },
  );
  const view = render(<RouterProvider router={router} />);
  fireEvent.change(screen.getByLabelText('name'), { target: { value: 'half-typed' } });
  return { router, close: view.unmount };
}
const ways = {
  Back: { go: (router: ReturnType<typeof open>['router']) => void router.navigate(-1), to: '/apps' },
  Crumb: { go: () => fireEvent.click(screen.getByText('Crumb')), to: '/apps' },
  Bar: { go: () => fireEvent.click(screen.getByText('Bar')), to: '/dashboard' },
};

for (const motion of ['full', 'reduced'] as const)
  test.each(Object.entries(ways))(`with ${motion} motion, %s asks before a draft is lost and goes once it is allowed`, async (_, { go, to }) => {
    if (motion === 'reduced') document.documentElement.dataset.orbisMotion = 'reduced';
    const { router, close } = open();
    await act(async () => go(router));
    fireEvent.click(await screen.findByText('Keep editing'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(router.state.location.pathname).toBe('/apps/create');
    expect((screen.getByLabelText('name') as HTMLInputElement).value).toBe('half-typed');
    expect(animate).not.toHaveBeenCalled();
    await act(async () => go(router));
    fireEvent.click(await screen.findByText('Discard changes'));
    await waitFor(() => expect(router.state.location.pathname).toBe(to));
    expect(animate.mock.calls.length > 0).toBe(motion === 'full');
    close();
  });

test('an app being added keeps its page, and a finished one leaves without a question', async () => {
  const { router, close } = open();
  fireEvent.click(screen.getByText('Add'));
  await act(async () => ways.Bar.go());
  expect(router.state.location.pathname).toBe('/apps/create');
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByText('Added'));
  await act(async () => ways.Bar.go());
  await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard'));
  close();
});

test.each(['/apps/Create', '/Apps/%63reate/'])('the page opened as %s asks and stays the same way', async (address) => {
  const { router, close } = open(address);
  await act(async () => ways.Bar.go());
  fireEvent.click(await screen.findByText('Keep editing'));
  expect(router.state.location.pathname).toBe(address);
  fireEvent.click(screen.getByText('Add'));
  await act(async () => ways.Crumb.go());
  expect(router.state.location.pathname).toBe(address);
  close();
});
