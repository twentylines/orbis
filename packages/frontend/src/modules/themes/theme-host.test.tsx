import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setLook, stayPlain, type ThemeOfLook } from './active-look';
import { firstScreenIsUp } from './first-screen/first-screen';
import { choiceMayDiffer, readFirstLook } from './theme-choice';
import { coverSession, currentCover, endSessionCover, openCover, rememberArrival } from './session/session-cover';
import { ThemeHost } from './theme-host';

const { loader, state, session } = vi.hoisted(() => ({
  loader: {
    startTheme: vi.fn(async () => undefined),
    hideTheme: vi.fn(),
    followChoice: vi.fn(async () => undefined),
    reportFailedStart: vi.fn(),
    finishStart: vi.fn(),
  },
  session: { isLoggedIn: true, sessionEpoch: {} },
  state: { answer: async (): Promise<Response> => new Response(), asked: [] as string[], ready: [] as boolean[], started: false },
}));
vi.mock('./loader/theme-loader', () => loader);
vi.mock('@/context/user-context', () => {
  return { useUserContext: () => session };
});
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { mode: 'dark' } }) }));
vi.mock('@/components/startup/startup-boundary', () => ({
  useStartupComplete: () => state.started,
  useStartupAppearanceReady: (ready: boolean) => state.ready.push(ready),
}));
vi.mock('@/lib/dashboard-session-transport', () => ({
  dashboardFetch: (url: string) => {
    state.asked.push(url);
    return state.answer();
  },
}));
const plain = { theme: null, mode: null, scheme: null, look: null };
const themed = { ...plain, theme: 'hills', look: { id: 'hills', name: 'Hills', version: '1.0.0', api: 1, url: '/look' } };

beforeEach(() => {
  vi.useFakeTimers();
  session.isLoggedIn = true;
  state.asked = [];
  state.ready = [];
  state.started = false;
});
afterEach(async () => {
  cleanup();
  await pass();
  setLook(null);
  stayPlain(false);
  localStorage.clear();
  vi.clearAllMocks();
  vi.useRealTimers();
});
const show = () => render(<ThemeHost>Home</ThemeHost>);
const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

test('without a theme Home never waits, and nothing but one question is asked', async () => {
  state.answer = async () => Response.json(plain);
  show();
  expect(screen.getByText('Home')).toBeTruthy();
  await pass();
  expect(state.asked).toEqual(['/api/themes/mine']);
  expect(state.ready).not.toContain(false);
  expect(loader.startTheme).not.toHaveBeenCalled();
});

test('a browser that knows a theme waits for it, but not longer than two and a half seconds', async () => {
  localStorage.setItem('orbis-theme-expected', '{"mine":true,"sign-in":true}');
  state.answer = () => new Promise(() => undefined);
  show();
  expect(screen.queryByText('Home')).toBeNull();
  await pass(2400);
  expect(screen.queryByText('Home')).toBeNull();
  await pass(200);
  expect(screen.getByText('Home')).toBeTruthy();
  expect(state.ready.at(-1)).toBe(true);
});

test('a server that refuses shows Orbis at once with the reason', async () => {
  localStorage.setItem('orbis-theme-expected', '{"mine":true,"sign-in":true}');
  state.answer = async () => Response.json({ message: 'Down.' }, { status: 503 });
  show();
  await pass();
  expect(screen.getByText('Home')).toBeTruthy();
  expect(loader.reportFailedStart).toHaveBeenCalledWith(expect.objectContaining({ message: 'Down.' }));
});

test('remembers a theme for the next start, and the safe address asks nothing at all', async () => {
  state.answer = async () => Response.json(themed);
  show();
  await pass();
  expect(loader.startTheme).toHaveBeenCalledOnce();
  expect(localStorage.getItem('orbis-theme-expected')).toBe('{"mine":true,"sign-in":true,"last":"mine"}');
  cleanup();
  state.asked = [];
  stayPlain(true);
  show();
  await pass(60_000);
  expect(screen.getByText('Home')).toBeTruthy();
  expect(state.asked).toEqual([]);
});

test('an answer of the assistant asks at once whether it chose another theme', async () => {
  state.answer = async () => Response.json(themed);
  show();
  await pass();
  state.asked = [];
  act(() => choiceMayDiffer());
  await pass();
  expect(state.asked).toEqual(['/api/themes/mine']);
});

test('a bypassed sign-in clears the personal theme before showing the page', async () => {
  stayPlain('sign-in');
  state.answer = async () => Response.json(themed);
  const view = show();
  await pass();
  act(() => setLook({ id: 'hills', windows: false, categories: 'cards', theme: {} as ThemeOfLook }));
  loader.hideTheme.mockImplementationOnce(() => setLook(null));
  session.isLoggedIn = false;
  session.sessionEpoch = {};
  view.rerender(<ThemeHost>Sign in</ThemeHost>);
  expect(screen.queryByText('Sign in')).toBeNull();
  await pass();
  expect(loader.hideTheme).toHaveBeenCalledOnce();
  expect(screen.getByText('Sign in')).toBeTruthy();
  expect(state.asked).toEqual(['/api/themes/mine']);
});

const wearing = () => setLook({ id: 'hills', windows: false, categories: 'cards', theme: {} as ThemeOfLook });
const logOut = async () => {
  const view = show();
  await pass();
  act(wearing);
  loader.hideTheme.mockImplementationOnce(() => setLook(null));
  session.isLoggedIn = false;
  session.sessionEpoch = {};
  return view;
};

test.each([false, true])('after a logout the sign-in page waits for its own theme, also when the page is new: %s', async (remounted) => {
  state.answer = async () => Response.json(themed);
  const view = await logOut();
  loader.startTheme.mockClear();
  const cover = openCover({ template: 'shutdown', reason: 'logout', step: 'Logging out' });
  if (remounted) view.unmount();
  localStorage.clear();
  if (remounted) render(<ThemeHost>Sign in</ThemeHost>);
  else view.rerender(<ThemeHost>Sign in</ThemeHost>);
  expect(screen.queryByText('Sign in')).toBeNull();
  await pass();
  expect(screen.getByText('Sign in')).toBeTruthy();
  const [, { who, late }] = loader.startTheme.mock.calls[0] as unknown as [unknown, { who: string; late: () => boolean }];
  expect([who, late()]).toEqual(['sign-in', false]);
  cover.end();
});

test.each(['restart', 'suspend'] as const)(
  'logging out of a page that came after a %s keeps the goodbye and the theme until the sign-in page is there',
  async (reason) => {
    state.answer = async () => Response.json(themed);
    localStorage.setItem('orbis-theme-expected', '{"mine":true,"sign-in":true}');
    wearing();
    rememberArrival({ reason });
    const view = await logOut();
    expect(currentCover()?.reason).toBe(reason);
    act(() => coverSession({ template: 'shutdown', reason: 'logout', step: 'Logging off' }));
    view.unmount();
    await act(() => vi.dynamicImportSettled());
    expect(currentCover()?.reason).toBe('logout');
    expect(loader.hideTheme).not.toHaveBeenCalled();
    render(<ThemeHost>Sign in</ThemeHost>);
    act(endSessionCover);
    await pass();
    expect(loader.hideTheme).not.toHaveBeenCalled();
  },
);

test('a sign-in page that gets no answer does not keep the look of the account', async () => {
  state.answer = async () => Response.json(themed);
  const view = await logOut();
  state.answer = () => new Promise(() => undefined);
  view.rerender(<ThemeHost>Sign in</ThemeHost>);
  await pass(2600);
  expect(loader.hideTheme).toHaveBeenCalledOnce();
  expect(screen.getByText('Sign in')).toBeTruthy();
});

test('the first visit of a browser takes the theme of the sign-in page until somebody types', async () => {
  session.isLoggedIn = false;
  state.started = true;
  state.answer = async () => Response.json(themed);
  render(
    <ThemeHost>
      <input type="checkbox" />
      <input aria-label="Name" />
    </ThemeHost>,
  );
  await pass();
  const [, { late }] = loader.startTheme.mock.calls[0] as unknown as [unknown, { late: () => boolean }];
  expect(late()).toBe(false);
  (screen.getByLabelText('Name') as HTMLInputElement).value = 'ada';
  expect(late()).toBe(true);
});

test('a browser that never showed the theme starts empty and waits for it', async () => {
  session.isLoggedIn = false;
  state.answer = async () => Response.json(themed);
  const first = readFirstLook('sign-in')('sign-in');
  await pass();
  await first;
  expect(state.asked).toEqual(['/api/themes/sign-in']);
  expect(firstScreenIsUp()).toBe(true);
  loader.startTheme.mockImplementationOnce(() => new Promise(() => undefined));
  show();
  expect(screen.queryByText('Home')).toBeNull();
  await pass(2500);
  expect(screen.getByText('Home')).toBeTruthy();
  expect(firstScreenIsUp()).toBe(false);
});

test('without a theme the first visit is not covered, and a slow answer does not hold it', async () => {
  state.answer = async () => Response.json(plain);
  const first = readFirstLook('sign-in')('sign-in');
  await pass();
  await first;
  expect(firstScreenIsUp()).toBe(false);
  await pass(6000);
  state.answer = () => new Promise(() => undefined);
  const done = vi.fn();
  void readFirstLook('mine')('mine').then(done);
  await pass(1000);
  expect(done).toHaveBeenCalled();
  expect(firstScreenIsUp()).toBe(false);
});
