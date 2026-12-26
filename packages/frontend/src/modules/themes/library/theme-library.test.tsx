import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setLook, type Look } from '../active-look';
import type { InstalledTheme } from './themes-api';
import { ThemeSetting } from './theme-setting';
import { ThemeDetails } from './theme-details';
import { ThemeStore } from './theme-store';
import { ThemeUpdateRow, useThemeUpdates } from './theme-update-row';

const { answers, asked, user, update, wearLook, returnToOrbis } = vi.hoisted(() => ({
  answers: new Map<string, (init?: RequestInit) => Response>(),
  asked: [] as string[],
  user: { id: 7, operator: true },
  update: vi.fn(),
  wearLook: vi.fn(async (_choice: unknown) => true),
  returnToOrbis: vi.fn(async () => true),
}));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: {}, update }) }));
vi.mock('@/desktop/window-visibility', () => ({ useWindowVisible: () => true }));
vi.mock('../loader/theme-loader', () => ({ wearLook, returnToOrbis, followChoice: async () => undefined }));
vi.mock('@/lib/dashboard-session-transport', () => ({
  dashboardFetch: async (url: string, init?: RequestInit) => {
    const call = `${init?.method ?? 'GET'} ${url}`;
    asked.push(call);
    return answers.get(call)?.(init) ?? Response.json({});
  },
}));

const hills: InstalledTheme = {
  id: 'hills',
  digest: 'a'.repeat(64),
  name: 'Hills',
  version: '1.0.0',
  schemes: [],
  screenshots: [],
  bytes: 1,
  source: 'file',
  withdrawn: null,
  problem: null,
  look: { id: 'hills', name: 'Hills', version: '1.0.0', api: 1, url: '/look.json' },
  update: null,
};
const share = (more = {}) =>
  answers.set('GET /api/themes/publishing', () => Response.json({ available: true, damagedKey: false, sent: [], waiting: [], themes: [], ...more }));
const installed = (...themes: InstalledTheme[]) =>
  answers.set('GET /api/themes', () => Response.json({ manage: user.operator, problem: null, themes }));
const show = (page: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{page}</MemoryRouter>
    </QueryClientProvider>,
  );
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const choose = async (menu: string, name: string) => {
  fireEvent.keyDown(screen.getByRole('button', { name: `More for ${menu}` }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name }));
};
const offered = async (menu: string) => {
  fireEvent.keyDown(screen.getByRole('button', { name: `More for ${menu}` }), { key: 'ArrowDown' });
  const labels = (await screen.findAllByRole('menuitem')).map(({ textContent }) => textContent);
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  return labels;
};

const scrolled = vi.fn();
beforeEach(() => {
  Element.prototype.scrollIntoView = scrolled;
  share({ available: false });
  answers.set('GET /api/themes/catalogue', () => Response.json({ available: false, problem: null, themes: [] }));
});
afterEach(() => {
  cleanup();
  act(() => setLook(null));
  answers.clear();
  asked.length = 0;
  scrolled.mockClear();
  user.operator = true;
  wearLook.mockReset().mockResolvedValue(true);
  returnToOrbis.mockReset().mockResolvedValue(true);
});

test('refresh checks the store again and shows the download requirements', async () => {
  installed();
  answers.set('GET /api/themes/catalogue', () => Response.json({ available: true, themes: [] }));
  answers.set('GET /api/themes/catalogue?refresh=1', () =>
    Response.json({
      available: true,
      themes: [{ id: 'hills', name: 'Hills', newest: { version: '1.0.0', engine: '1.2', orbis: '1.0.1', bytes: 2048 } }],
    }),
  );
  show(<ThemeStore />);
  await screen.findByText('No themes in the store yet.');
  await choose('themes', 'Refresh');
  expect((await screen.findByRole('link', { name: 'Hills' })).getAttribute('href')).toBe('/app-store?view=themes&theme=hills');
  cleanup();
  answers.set('GET /api/themes/catalogue', answers.get('GET /api/themes/catalogue?refresh=1') as () => Response);
  show(<ThemeDetails id="hills" />);
  expect(await screen.findByText('Orbis 1.0.1')).toBeTruthy();
  expect(screen.getByText('2.0 KB')).toBeTruthy();
});

test.each(['Install', 'Update'])('%s submits the shown package and refreshes a changed offer', async (action) => {
  const offer = { version: '1.1.0', sha256: 'b'.repeat(64) };
  const next = { version: '2.0.0', sha256: 'c'.repeat(64) };
  let shown = offer;
  let submitted: unknown;
  answers.set('GET /api/themes', () =>
    Response.json({ manage: true, themes: action === 'Install' ? [] : [{ ...hills, source: 'catalogue', update: shown }] }),
  );
  answers.set('GET /api/themes/catalogue', () =>
    Response.json({ available: true, themes: [{ id: 'hills', name: 'Hills', installed: action === 'Update' ? '1.0.0' : null, newest: shown }] }),
  );
  answers.set('POST /api/themes/catalogue/hills', (init) => {
    submitted = JSON.parse(String(init?.body));
    shown = next;
    return Response.json({ message: 'The offer changed.' }, { status: 409 });
  });
  if (action === 'Update') setLook({ id: 'hills', windows: false, categories: 'cards', theme: { name: 'Hills', scheme: null } } as Look);
  show(<ThemeDetails id="hills" />);
  fireEvent.click(await screen.findByRole('button', { name: action }));
  expect(await screen.findByText('The offer changed.')).toBeTruthy();
  expect(submitted).toEqual(offer);
  expect((await screen.findAllByText(/2\.0\.0/)).length).toBeGreaterThan(0);
});

test('an opened theme shows its pictures, and Install also puts it on', async () => {
  let there = false;
  const pictures = ['/one', '/two'];
  answers.set('GET /api/themes', () => Response.json({ manage: true, themes: there ? [{ ...hills, screenshots: pictures }] : [] }));
  answers.set('GET /api/themes/catalogue', () =>
    Response.json({
      available: true,
      themes: [{ id: 'hills', name: 'Hills', screenshots: pictures, installed: there ? '1.0.0' : null, newest: { version: '1.0.0', bytes: 1 } }],
    }),
  );
  answers.set('POST /api/themes/catalogue/hills', () => {
    there = true;
    return Response.json({});
  });
  show(<ThemeDetails id="hills" />);
  await screen.findByRole('heading', { name: 'Hills' });
  press('Picture 2');
  expect(screen.getByRole('button', { name: 'Picture 2' }).getAttribute('aria-pressed')).toBe('true');
  press('Install');
  await waitFor(() => expect(wearLook).toHaveBeenCalledWith(expect.objectContaining({ theme: 'hills', look: hills.look })));
  await screen.findByText('Not in use');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Install' }).hasAttribute('disabled')).toBe(false));
  press('Install');
  await waitFor(() => expect(wearLook).toHaveBeenCalledTimes(2));
  expect(asked.filter((call) => call.startsWith('POST'))).toHaveLength(1);
});

test('a theme that cannot be shown leaves everything as it is and says why', async () => {
  installed(hills);
  wearLook.mockRejectedValue(new Error('Its files could not be read.'));
  show(<ThemeStore />);
  await screen.findByText('Hills');
  press('Install');
  expect(await screen.findByText('Its files could not be read.')).toBeTruthy();
  expect(screen.getByText('Using Default.')).toBeTruthy();
});

test('a member chooses, and changes nothing for others', async () => {
  user.operator = false;
  installed(hills);
  show(<ThemeStore />);
  await screen.findByText('Hills');
  expect(screen.getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label'))).toEqual([
    'More for themes',
    'Install',
  ]);
  expect(await offered('themes')).toEqual(['How themes work']);
  expect(asked).toEqual(['GET /api/themes']);
});

test('a theme with a problem gives its reason and cannot be used', async () => {
  installed({ ...hills, look: null, problem: 'Its files are damaged.' }, { ...hills, id: 'lake', name: 'Lake', withdrawn: 'Too slow.' });
  show(<ThemeStore />);
  expect(await screen.findByText('Its files are damaged.')).toBeTruthy();
  expect(screen.getByText('Switched off: Too slow.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Allow again' })).toHaveLength(1);
});

test('a withdrawn theme still on screen offers a safe way back', async () => {
  installed({ ...hills, look: null, withdrawn: 'Too slow.' });
  setLook({ id: 'hills', windows: false, categories: 'cards', theme: { name: 'Hills', scheme: null } } as Look);
  show(<ThemeStore />);
  await screen.findByText('Withdrawn. Too slow. Select “Use Default” to switch now.');
  expect(screen.getByRole('button', { name: 'Use Default' })).toBeTruthy();
});

test('removing the theme on the screen waits for unsaved work', async () => {
  installed(hills);
  returnToOrbis.mockResolvedValue(false);
  setLook({ id: 'hills', windows: false, categories: 'cards', theme: { name: 'Hills', scheme: null } } as Look);
  show(<ThemeStore />);
  await screen.findByText('In use');
  await choose('Hills', 'Remove');
  fireEvent.click((await screen.findAllByRole('button', { name: 'Remove' })).at(-1) as HTMLElement);
  await waitFor(() => expect(returnToOrbis).toHaveBeenCalledOnce());
  expect(asked.some((call) => call.startsWith('DELETE'))).toBe(false);
});

test('without a list Settings still offers Default and says what is wrong', async () => {
  answers.set('GET /api/themes', () => Response.json({ message: 'The list is damaged.' }, { status: 503 }));
  show(<ThemeSetting />);
  expect(await screen.findByText('The installed themes could not be read.')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Theme/ }).textContent).toContain('Default');
});

test('a theme and its colours are chosen without a question, also while the one before is still loading', async () => {
  const schemes = [
    { id: 'sage', name: 'Sage' },
    { id: 'pewter', name: 'Pewter' },
  ];
  installed({ ...hills, schemes });
  setLook({ id: 'hills', windows: false, categories: 'cards', theme: { name: 'Hills', scheme: null } } as Look);
  wearLook.mockReturnValue(new Promise(() => undefined));
  show(<ThemeSetting />);
  for (const [name, scheme] of [
    ['Sage', 'sage'],
    ['Pewter', 'pewter'],
  ]) {
    fireEvent.keyDown(await screen.findByRole('button', { name: /Colours of Hills/ }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitemradio', { name }));
    await waitFor(() => expect(wearLook).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'hills', scheme })));
  }
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.queryByText(/sign-in page/)).toBeNull();
});

test('operators choose what the Turn off box of a theme acts on, and only while a theme draws one', async () => {
  installed(hills);
  const control = () => screen.queryByRole('button', { name: /Turn off and Restart control/ });
  const wear = (power?: () => null) =>
    act(() => setLook({ id: 'hills', windows: false, categories: 'cards', theme: { name: 'Hills', scheme: null, power } } as unknown as Look));
  show(<ThemeSetting />);
  expect(control()).toBeNull();
  wear();
  expect(control()).toBeNull();
  wear(() => null);
  expect(control()?.textContent).toContain('Orbis');
  fireEvent.keyDown(control() as HTMLElement, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'This server' }));
  expect(update).toHaveBeenCalledWith({ powerControl: 'server' });
  cleanup();
  user.operator = false;
  show(<ThemeSetting />);
  expect(control()).toBeNull();
});

const newest = { ...hills, version: '1.1.0', digest: 'd'.repeat(64) };
const adds = (answer: (body: unknown, replace: string | null) => Response) => {
  const seen: { body: unknown; replace: string | null }[] = [];
  const reply = (replace: string | null) => (init?: RequestInit) => {
    const body = init?.body instanceof FormData ? [...init.body.keys()] : JSON.parse(String(init?.body));
    seen.push({ body, replace });
    return answer(body, replace);
  };
  answers.set('POST /api/themes', reply(null));
  for (const digest of ['a', 'd']) answers.set(`POST /api/themes?replace=${digest.repeat(64)}`, reply(digest));
  return seen;
};
const inFolder = (path: string) => Object.defineProperty(new File(['{}'], 'x'), 'webkitRelativePath', { value: `my-hills/${path}` });
const chooseFolder = (...paths: string[]) => fireEvent.change(screen.getByLabelText('Theme folder'), { target: { files: paths.map(inFolder) } });
const isThere = ({ version, digest }: InstalledTheme) =>
  Response.json(
    { message: `Hills ${version} is installed.`, installed: { id: 'hills', name: 'Hills', version, source: 'file', digest } },
    { status: 409 },
  );

test('Create your own installs a small theme under a free id', async () => {
  installed(hills);
  const seen = adds(() => Response.json({ theme: { id: 'hills-2', name: 'Hills', version: '1.0.0', digest: 'e'.repeat(64) } }));
  show(<ThemeStore />);
  await screen.findByText('Hills');
  press('Create your own');
  press('Create');
  expect(seen).toHaveLength(0);
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: ' Hills ' } });
  press('Create');
  expect(await screen.findByText('Hills 1.0.0 was added.')).toBeTruthy();
  const { files } = seen[0]?.body as { files: Record<string, string> };
  expect(JSON.parse(files['theme.json'] ?? '')).toMatchObject({ id: 'hills-2', name: 'Hills' });
});

test('a folder asks before it replaces a theme, then follows its own changes without asking', async () => {
  installed(hills);
  let now = hills;
  const seen = adds((_body, replace) => {
    if (replace !== now.digest[0]) return isThere(now);
    now = newest;
    return Response.json({ theme: { id: 'hills', name: 'Hills', version: newest.version, digest: newest.digest } });
  });
  show(<ThemeStore />);
  await screen.findByText('Hills');
  chooseFolder('theme.json', 'templates/start.html', '.git/config');
  await screen.findByText('Replace Hills?');
  press('Cancel');
  expect(seen).toEqual([{ body: ['theme.json', 'templates/start.html'], replace: null }]);
  chooseFolder('theme.json');
  await screen.findByText('Replace Hills?');
  press('Replace');
  await screen.findByText('Hills 1.1.0 was added.');
  expect(seen.map(({ replace }) => replace)).toEqual([null, null, 'a']);
  chooseFolder('theme.json');
  await waitFor(() => expect(seen.map(({ replace }) => replace)).toEqual([null, null, 'a', null, 'd']));
  expect(screen.queryByText('Replace Hills?')).toBeNull();
});

test('a folder that is no theme, or a theme with a mistake, changes nothing and says why', async () => {
  installed(hills);
  const seen = adds(() => Response.json({ message: 'theme.json: "name" is missing.', messages: [] }, { status: 400 }));
  show(<ThemeStore />);
  await screen.findByText('Hills');
  chooseFolder('photo.jpg', 'inside/theme.json');
  expect(await screen.findByText(/has no theme\.json/)).toBeTruthy();
  expect(seen).toHaveLength(0);
  chooseFolder('theme.json');
  expect(await screen.findByText('theme.json: "name" is missing.')).toBeTruthy();
  expect(scrolled).toHaveBeenCalledTimes(2);
});

test('only a theme from a file can be downloaded, and only operators make themes', async () => {
  installed(hills, { ...hills, id: 'lakes', name: 'Lakes', source: 'catalogue' });
  show(<ThemeStore />);
  await screen.findByText('Lakes');
  expect(await offered('Hills')).toEqual(['Make an editable copy', 'Download', 'Remove']);
  expect(await offered('Lakes')).toEqual(['Make an editable copy', 'Remove']);
  expect(await offered('themes')).toEqual(expect.arrayContaining(['Add from a file', 'Refresh', 'How themes work']));
  cleanup();
  user.operator = false;
  installed(hills);
  show(<ThemeStore />);
  await screen.findByText('Hills');
  expect(screen.queryByRole('button', { name: /Create|folder|Download/ })).toBeNull();
});

test('the updates page lists newer themes for operators, and says why one could not be updated', async () => {
  const Rows = () => useThemeUpdates().map((theme) => <ThemeUpdateRow key={theme.id} theme={theme} />);
  const newer = { ...hills, update: { version: '1.1.0', sha256: 'b'.repeat(64), notes: '' } };
  installed(newer, { ...hills, id: 'current', name: 'Current' }, { ...newer, id: 'gone', name: 'Gone', withdrawn: 'It was withdrawn.' });
  answers.set('POST /api/themes/catalogue/hills', () => Response.json({ message: 'The disk is full.' }, { status: 507 }));
  show(<Rows />);
  expect((await screen.findByRole('link')).textContent).toBe('HillsTheme, version 1.0.0 to 1.1.0');
  press('Update Hills');
  expect((await screen.findByRole('alert')).textContent).toBe('The disk is full.');
  answers.set('POST /api/themes/catalogue/hills', () => {
    installed(hills);
    return Response.json({});
  });
  press('Update Hills');
  await waitFor(() => expect(screen.queryByRole('link')).toBeNull());
  expect(wearLook).not.toHaveBeenCalled();
  cleanup();
  user.operator = false;
  installed(newer);
  asked.length = 0;
  show(<Rows />);
  await waitFor(() => expect(asked).toContain('GET /api/themes'));
  expect(screen.queryByRole('link')).toBeNull();
});

const digest = 'd'.repeat(64);
const toPublish = {
  id: 'hills',
  name: 'Hills',
  version: '1.0.0',
  previous: null,
  notes: '',
  size: 2048,
  files: [{ name: 'theme.json', bytes: 2048 }],
  pictures: [],
  left: [],
  stays: '',
  found: [],
  problems: [],
  hints: [],
  digest,
};
const submission = { digest, at: 1, download: '', submit: 'https://github.com/someone/store/issues/new' };
const confirm = async (name: string) => {
  const button = (await screen.findByRole('button', { name })) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
};

test('a theme is published as a file for the page of the store, exactly as it was seen', async () => {
  const bodies: unknown[] = [];
  installed(hills);
  share();
  answers.set('POST /api/themes/publishing/hills/prepare', () => Response.json(toPublish));
  answers.set('POST /api/themes/publishing/hills', (init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ submission, next: 'Make a settings backup now.' });
  });
  answers.set(`GET /api/themes/publishing/files/${digest}`, () => new Response('zip'));
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  URL.createObjectURL = vi.fn(() => 'blob:theme');
  URL.revokeObjectURL = vi.fn();
  show(<ThemeStore />);
  await screen.findByText('Hills');
  await waitFor(() => expect(asked).toContain('GET /api/themes/publishing'));
  await choose('Hills', 'Publish');
  await confirm('Publish');
  await screen.findByText('Make a settings backup now.');
  expect(bodies).toEqual([{ digest, notes: '', personal: false }]);
  expect(open).not.toHaveBeenCalled();
  await confirm('Save file and open store');
  expect(open).toHaveBeenCalledWith(submission.submit, '_blank', 'noopener,noreferrer');
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  open.mockRestore();
});

test('what looks private needs a yes of its own, and a problem leaves nothing to press', async () => {
  installed(hills);
  share();
  const found = [{ file: 'home.html', line: 3, text: '192.168.1.10', what: 'an address at home' }];
  answers.set('POST /api/themes/publishing/hills/prepare', () => Response.json({ ...toPublish, found }));
  show(<ThemeStore />);
  await screen.findByText('Hills');
  await waitFor(() => expect(asked).toContain('GET /api/themes/publishing'));
  await choose('Hills', 'Publish');
  await screen.findByText(/192\.168\.1\.10/);
  const publish = screen.getByRole('button', { name: 'Publish' }) as HTMLButtonElement;
  expect(publish.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText('Publish it anyway'));
  expect(publish.disabled).toBe(false);
  press('Not now');
  answers.set('POST /api/themes/publishing/hills/prepare', () => Response.json({ ...toPublish, problems: ['Say who made it.'] }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await choose('Hills', 'Publish');
  await screen.findByText('Say who made it.');
  expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
});

test('what an AI app asks to publish is shown as it asked, and can be declined', async () => {
  installed(hills);
  share({ waiting: [{ id: 'hills', by: 'Claude' }] });
  answers.set('GET /api/themes/publishing/hills/request', () => Response.json({ ...toPublish, by: 'Claude' }));
  show(<ThemeStore />);
  await screen.findByText('Claude asks to publish it.');
  await choose('Hills', 'Publish');
  await screen.findByText('Claude asks. Then everybody can install it.');
  await confirm('Decline');
  await waitFor(() => expect(asked).toContain('DELETE /api/themes/publishing/hills/request'));
  expect(asked).not.toContain('POST /api/themes/publishing/hills');
});

test('only what is public can be withdrawn', async () => {
  installed(hills);
  share({ themes: [{ id: 'hills', name: 'Hills', versions: [{ version: '1.0.0', withdrawn: null }] }] });
  answers.set('POST /api/themes/publishing/hills/withdraw', () => Response.json({}));
  show(<ThemeStore />);
  await screen.findByText('Hills');
  await waitFor(() => expect(asked).toContain('GET /api/themes/publishing'));
  expect(await offered('Hills')).toEqual(['Make an editable copy', 'Publish', 'Withdraw', 'Download', 'Remove']);
  await choose('Hills', 'Withdraw');
  fireEvent.change(await screen.findByLabelText('Why? Everybody can read this.'), { target: { value: 'Broken on phones' } });
  await confirm('Withdraw');
  await screen.findByText('The withdrawal was sent to the theme store.');
});

test('a theme goes to the store with one press once GitHub is connected', async () => {
  installed(hills);
  share();
  let login: string | null = null;
  const bodies: unknown[] = [];
  answers.set('GET /api/themes/publishing/github', () => Response.json({ available: true, login, problem: null }));
  answers.set('POST /api/themes/publishing/hills/prepare', () => Response.json({ ...toPublish, login, digest: login ? 'e'.repeat(64) : digest }));
  answers.set('POST /api/themes/publishing/github/connect', () =>
    Response.json({ code: 'ABCD-1234', address: 'https://github.com/login/device', expiresAt: Date.now() + 60_000, interval: 0.01 }),
  );
  let polls = 0;
  answers.set('POST /api/themes/publishing/github/poll', () => {
    if (++polls > 1) login = 'someone';
    return Response.json({ available: true, login, problem: null, waiting: !login, interval: 0.01 });
  });
  answers.set('POST /api/themes/publishing/hills', (init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ sent: true, next: null, issue: { url: 'https://github.com/a/b/issues/1', status: 'waiting' } });
  });
  show(<ThemeStore />);
  await screen.findByText('Hills');
  await waitFor(() => expect(asked).toContain('GET /api/themes/publishing'));
  await choose('Hills', 'Publish');
  await screen.findByRole('button', { name: 'Send it as a file instead' });
  await confirm('Connect GitHub');
  await screen.findByText('ABCD-1234');
  await screen.findByText('someone');
  await confirm('Publish');
  await screen.findByText('Hills was sent to the theme store.');
  expect(bodies).toEqual([{ digest: 'e'.repeat(64), notes: '', personal: false }]);
});

test('a refusal of GitHub says why, and the file is still there to take', async () => {
  installed(hills);
  share();
  answers.set('GET /api/themes/publishing/github', () => Response.json({ available: true, login: 'someone', problem: null }));
  answers.set('POST /api/themes/publishing/hills/prepare', () => Response.json({ ...toPublish, login: 'someone' }));
  answers.set('POST /api/themes/publishing/hills', () =>
    Response.json({ sent: true, submission, next: null, problem: 'GitHub refused the request (403).' }),
  );
  answers.set(`GET /api/themes/publishing/files/${digest}`, () => new Response('zip'));
  show(<ThemeStore />);
  await screen.findByText('Hills');
  await waitFor(() => expect(asked).toContain('GET /api/themes/publishing'));
  await choose('Hills', 'Publish');
  await confirm('Publish');
  await screen.findByText('GitHub refused the request (403).');
  await screen.findByRole('button', { name: 'Save file and open store' });
});

test('what the theme store answered is shown with the theme', async () => {
  installed(hills);
  share({
    sent: [{ action: 'publish', id: 'hills', versions: ['1.0.0'], issue: { url: 'https://github.com/a/b/issues/1', status: 'needs-changes' } }],
  });
  show(<ThemeStore />);
  await screen.findByText('The theme store asks for changes in version 1.0.0.');
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  await choose('Hills', 'View on GitHub');
  expect(open).toHaveBeenCalledWith('https://github.com/a/b/issues/1', '_blank', 'noopener,noreferrer');
  open.mockRestore();
});
