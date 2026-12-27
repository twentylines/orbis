import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { subscribeThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { setLook, type ThemeOfLook } from '../active-look';
import {
  afterCover,
  closeCover,
  coverSession,
  currentCover,
  endSessionCover,
  goodbyePlayed,
  openCover,
  sessionReady,
  updateSessionCover,
  type CoverState,
} from './session-cover';
import { SessionCoverHost } from './session-cover-host';
import { createSessionScreen } from './session-screen';

const startup = '<if data="session.after-restart"><scene seconds="2">Booting</scene></if><scene><p>Welcome {user.name}</p></scene>';
const shutdown = `<if data="session.over" not><scene seconds="1">Saving</scene><scene>{session.step}</scene></if>
<if data="session.over"><scene><if data="session.reason" is="suspend"><part name="power.wake"/></if><p>{session.problem}</p></scene></if>`;
const look = (id = 'hills', templates: Partial<Record<'startup' | 'shutdown', string>> = { startup, shutdown }) => {
  const screens: ThemeOfLook['screens'] = {};
  for (const name of ['startup', 'shutdown'] as const) {
    const { nodes } = checkTemplate(templates[name] ?? '', name);
    if (templates[name]) screens[name] = createSessionScreen(name, nodes, () => undefined);
  }
  return { id, windows: false, categories: 'cards' as const, theme: { name: id, screens } as unknown as ThemeOfLook };
};
const logon: CoverState = { template: 'startup', reason: 'logon', step: 'Loading your workspace' };
const logout: CoverState = { template: 'shutdown', reason: 'logout', step: 'Logging off' };
const pass = async (ms: number) => {
  for (let left = ms; left >= 0; left -= 100) await act(() => vi.advanceTimersByTimeAsync(Math.min(100, left)));
};

beforeEach(() => {
  vi.useFakeTimers();
  setLook(look());
  render(<SessionCoverHost />);
});
afterEach(() => {
  cleanup();
  setLook(null);
  act(() => {
    for (let cover = currentCover(); cover; cover = currentCover()) closeCover(cover.id);
  });
  vi.useRealTimers();
});
const words = () => document.querySelector('.session-screen-stage')?.textContent;

test('the look of Orbis draws nothing, and nothing waits for it', async () => {
  act(() => setLook(null));
  act(() => coverSession(logout));
  expect(document.querySelector('dialog')).toBeNull();
  expect(goodbyePlayed()).toBeUndefined();
  act(() => sessionReady());
  expect(currentCover()).toBeNull();
});

test('the startup sound waits for the desktop, also after waking', async () => {
  const heard: string[] = [];
  const stop = subscribeThemeSound((event) => heard.push(event));
  act(() => coverSession({ ...logon, reason: 'suspend', afterRestart: true }));
  act(() => sessionReady());
  expect(words()).toBe('Booting');
  await pass(1900);
  expect(heard).toEqual([]);
  await pass(1000);
  expect(document.querySelector('dialog')).toBeNull();
  expect(heard).toEqual(['session.startup']);

  act(() => coverSession({ ...logon, reason: 'suspend', afterRestart: true }));
  act(() => sessionReady());
  act(() => endSessionCover());
  act(() => coverSession(logout));
  act(() => endSessionCover());
  expect(heard).toEqual(['session.startup']);
  stop();
});

test('scenes play in order, and the last one stays until Orbis is ready', async () => {
  act(() => coverSession({ ...logon, afterRestart: true }));
  expect(words()).toBe('Booting');
  await pass(2000);
  expect(words()).toContain('Welcome');
  await pass(10_000);
  expect(words()).toContain('Welcome');
  act(() => sessionReady());
  await pass(0);
  expect(document.querySelector('dialog')).toBeNull();
});

test('a quick server cuts scenes after three seconds at most, and nothing flashes', async () => {
  act(() => setLook(look('slow', { startup: '<scene seconds="12">One</scene>' })));
  act(() => coverSession(logon));
  act(() => sessionReady());
  await pass(2900);
  expect(words()).toBe('One');
  await pass(200);
  expect(document.querySelector('dialog')).toBeNull();
  act(() => setLook(look()));
  act(() => coverSession(logon));
  act(() => sessionReady());
  await pass(500);
  expect(words()).toContain('Welcome');
  await pass(200);
  expect(document.querySelector('dialog')).toBeNull();
});

test('the next look waits for the goodbye, but not longer than its scenes may take', async () => {
  act(() => coverSession(logout));
  let played = false;
  void goodbyePlayed()?.then(() => {
    played = true;
  });
  await pass(500);
  act(() => updateSessionCover({ over: true }));
  await pass(400);
  expect(played).toBe(false);
  await pass(3000);
  expect(played).toBe(true);
  expect(document.querySelector('dialog')).not.toBeNull();
  act(() => setLook(look('another')));
  expect(document.querySelector('dialog')).toBeNull();
});

test('a look that arrives after the screen went dark draws it as well', () => {
  setLook(null);
  act(() => void openCover(logout));
  expect(document.querySelector('dialog')).toBeNull();
  act(() => setLook(look('late')));
  expect(document.querySelector('dialog')).not.toBeNull();
});

test('signing in and out never has a button, gives way when it takes too long, and Escape ends it at once', async () => {
  const skipped = vi.fn();
  act(() => void openCover(logout, skipped));
  expect(screen.queryByRole('button')).toBeNull();
  fireEvent(document.querySelector('dialog') as Element, new Event('cancel', { cancelable: true }));
  expect(document.querySelector('dialog')).toBeNull();
  act(() => void openCover(logout, skipped));
  await pass(14_800);
  expect(document.querySelector('dialog')).not.toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  await pass(300);
  expect(document.querySelector('dialog')).toBeNull();
  expect(skipped).toHaveBeenCalledTimes(2);
  act(() => void openCover(logon, skipped));
  await pass(15_100);
  expect(document.querySelector('dialog')).toBeNull();
  expect(skipped).toHaveBeenCalledTimes(3);
});

test('a lost connection stays below the restart that explains it', () => {
  let restart!: ReturnType<typeof openCover>;
  act(() => {
    restart = openCover({ template: 'shutdown', reason: 'restart', step: 'Restarting Orbis' });
    openCover({ template: 'shutdown', reason: 'restart', step: 'Reconnecting to Orbis' }, undefined, true);
  });
  expect(words()).toBe('Saving');
  act(() => restart.end());
  expect(words()).toBe('Reconnecting to Orbis');
});

test('only a suspended Orbis can be woken, and the button answers the click itself', async () => {
  const wake = vi.fn();
  let cover!: ReturnType<typeof openCover>;
  act(() => {
    cover = openCover({ template: 'shutdown', reason: 'suspend', step: 'Orbis is suspended', over: true, wake });
  });
  expect(screen.queryByLabelText('Wake Orbis')).toBeNull();
  await pass(1700);
  const button = screen.getByLabelText('Wake Orbis');
  expect(button.getAttribute('part')).toBe('button power.wake');
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  expect(wake).toHaveBeenCalledOnce();
  act(() => cover.update({ waking: true }));
  expect(screen.getByLabelText('Waking Orbis').getAttribute('aria-busy')).toBe('true');
  fireEvent.click(screen.getByLabelText('Waking Orbis'));
  expect(wake).toHaveBeenCalledOnce();
  act(() => cover.end());
  act(() => void openCover({ template: 'shutdown', reason: 'off', step: 'Orbis is offline', over: true }));
  await pass(5000);
  expect(screen.queryByLabelText('Wake Orbis')).toBeNull();
});

test('a restart, an update and a shutdown lead to Sentinel only after a minute in which nothing changed', async () => {
  let cover!: ReturnType<typeof openCover>;
  const reasons = ['restart', 'update', 'off', 'reconnect'] as const;
  for (const reason of reasons) {
    act(() => {
      cover = openCover({ template: 'shutdown', reason, step: 'Preparing' });
    });
    await pass(59_000);
    expect(screen.queryByRole('button')).toBeNull();
    act(() => cover.update({ progress: 10 }));
    await pass(59_000);
    expect(screen.queryByRole('button')).toBeNull();
    act(() => cover.update({ step: 'Installing' }));
    await pass(59_000);
    expect(screen.queryByRole('button')).toBeNull();
    await pass(1200);
    expect(screen.getAllByRole('button')).toEqual([screen.getByText('Open Sentinel')]);
    act(() => cover.update({ progress: 20 }));
    expect(screen.queryByRole('button')).toBeNull();
    act(() => cover.end());
  }
  act(() => void openCover({ template: 'shutdown', reason: 'off', target: 'server', step: 'Server offline', over: true }, undefined, true));
  await pass(120_000);
  expect(screen.queryByRole('button')).toBeNull();
});

test('a start with a problem stays with its reason and the way to Sentinel', async () => {
  act(() => void openCover({ ...logon, problem: 'The update was undone.' }));
  await pass(20_000);
  expect(document.querySelector('.session-screen-problem')?.textContent).toBe('The update was undone.');
  expect(screen.getAllByRole('button')).toEqual([screen.getByText('Open Sentinel')]);
});

test('a sleeping Orbis has only its own button, until waking failed or takes too long', async () => {
  const skipped = vi.fn();
  const state: CoverState = { template: 'shutdown', reason: 'suspend', step: 'Orbis is suspended', over: true, wake: vi.fn() };
  let cover!: ReturnType<typeof openCover>;
  act(() => {
    cover = openCover(state, skipped, true);
  });
  await pass(120_000);
  expect(screen.getAllByRole('button')).toEqual([screen.getByLabelText('Wake Orbis')]);
  act(() => cover.update({ problem: 'The disk is full.', failed: true }));
  expect(screen.getAllByRole('button')).toEqual([screen.getByLabelText('Wake Orbis'), screen.getByText('Open Sentinel')]);
  fireEvent(document.querySelector('dialog') as Element, new Event('cancel', { cancelable: true }));
  expect(skipped).toHaveBeenCalledOnce();
});

test('a theme says that Orbis is waking up, and that it sleeps again when that did not work', async () => {
  const words = '<if data="session.waking"><p>Waking up</p></if><if data="session.waking" not><p>Asleep</p></if><part name="power.wake"/>';
  act(() => setLook(look('sleeper', { shutdown: words })));
  let cover!: ReturnType<typeof openCover>;
  act(() => {
    cover = openCover({ template: 'shutdown', reason: 'suspend', step: 'Orbis is suspended', over: true, wake: () => undefined }, undefined, true);
  });
  await pass(0);
  const shown = () => document.querySelector('.session-screen-stage p')?.textContent;
  expect(shown()).toBe('Asleep');
  act(() => cover.update({ waking: true }));
  expect(shown()).toBe('Waking up');
  act(() => cover.update({ waking: false, problem: 'The disk is full.', failed: true }));
  expect(shown()).toBe('Asleep');
});

test('a template that forgot the button still wakes Orbis, and a problem always shows the way to Sentinel', async () => {
  act(() => setLook(look('short', { shutdown: '<p>Good night</p>' })));
  act(
    () => void openCover({ template: 'shutdown', reason: 'suspend', step: 'Orbis is suspended', over: true, wake: vi.fn(), problem: 'No answer.' }),
  );
  await pass(1000);
  expect(screen.getByLabelText('Wake Orbis')).toBeTruthy();
  expect(screen.getByText('Open Sentinel')).toBeTruthy();
});

test('a button that goes away with its scene is put back once the last scene stands', async () => {
  act(() => setLook(look('two', { shutdown: '<scene seconds="1"><part name="power.wake"/></scene><scene><p>Good night</p></scene>' })));
  const wake = vi.fn();
  act(() => void openCover({ template: 'shutdown', reason: 'suspend', step: 'Orbis is suspended', over: true, wake }));
  await pass(2500);
  expect(words()).toBe('Good night');
  fireEvent.click(screen.getByLabelText('Wake Orbis'));
  expect(wake).toHaveBeenCalledOnce();
});

test('a template that breaks leaves the screen of Orbis', () => {
  const broken = look();
  if (broken.theme.screens)
    broken.theme.screens.shutdown = () => {
      throw new Error('broken');
    };
  act(() => setLook(broken));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const skipped = vi.fn();
  act(() => void openCover(logout, skipped));
  expect(document.querySelector('dialog')).toBeNull();
  expect(skipped).toHaveBeenCalledOnce();
  expect(currentCover()).toBeNull();
});

test('the look stays as long as something is covered', () => {
  const drop = vi.fn();
  let cover!: ReturnType<typeof openCover>;
  act(() => {
    cover = openCover({ template: 'shutdown', reason: 'update', step: 'Preparing' });
  });
  afterCover(drop);
  expect(drop).not.toHaveBeenCalled();
  act(() => cover.end());
  expect(drop).toHaveBeenCalledOnce();
});

test('a theme without templates still covers every session, in its own parts', async () => {
  const screens: ThemeOfLook['screens'] = {
    startup: createSessionScreen('startup', null, () => undefined),
    shutdown: createSessionScreen('shutdown', null, () => undefined),
  };
  act(() => setLook({ id: 'plain', windows: false, categories: 'cards', theme: { name: 'plain', screens } as unknown as ThemeOfLook }));
  act(() => coverSession(logon));
  expect(document.querySelector('[part="startup.title"]')?.textContent).toBe('Loading your workspace');
  expect(screen.getByRole('progressbar').getAttribute('aria-busy')).toBe('true');
  act(() => sessionReady());
  await pass(700);
  expect(document.querySelector('dialog')).toBeNull();
  const wake = vi.fn();
  const cover = openCover({ template: 'shutdown', reason: 'suspend', step: 'Orbis is suspended', over: true, wake }, undefined, true);
  await pass(0);
  const button = screen.getByRole('button', { name: 'Wake Orbis' });
  fireEvent.click(button);
  expect(wake).toHaveBeenCalledOnce();
  expect(screen.queryByRole('progressbar')).toBeNull();
  act(() => cover.update({ waking: true, step: 'Waking Orbis' }));
  expect(screen.getByRole('button', { name: 'Waking Orbis' })).toBe(button);
  act(() => cover.update({ waking: false, problem: 'The disk is full.', failed: true }));
  expect(screen.getByRole('button', { name: 'Open Sentinel' })).toBeTruthy();
  expect(document.querySelector('[part="shutdown.text"]')?.textContent).toBe('The disk is full.');
  act(() => cover.end());
  act(() => void openCover({ template: 'shutdown', reason: 'update', step: 'Downloading', progress: 41.6 }));
  expect(document.querySelector('[part="shutdown.title"]')?.textContent).toBe('Updating Orbis');
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('42');
});

test('a template that leaves out the reason still shows it, once', async () => {
  act(() => setLook(look('quiet', { shutdown: '<if data="session.over"><part name="power.wake"/><p>Asleep</p></if>' })));
  const state: CoverState = {
    template: 'shutdown',
    reason: 'suspend',
    step: 'Orbis is suspended',
    over: true,
    wake: vi.fn(),
    problem: 'The disk is full.',
  };
  const quiet = openCover(state, undefined, true);
  await pass(0);
  expect(document.querySelector('.session-screen-problem')?.textContent).toBe('The disk is full.');
  act(() => quiet.end());
  act(() => setLook(look()));
  openCover(state, undefined, true);
  await pass(0);
  expect(words()).toContain('The disk is full.');
  expect(document.querySelector('.session-screen-problem')).toBeNull();
});

test('a lost connection has a name of its own, and a theme from before it shows its restart', async () => {
  const lost: CoverState = { template: 'shutdown', reason: 'reconnect', target: 'orbis', step: 'Reconnecting to Orbis' };
  const old = '<if data="session.reason" is="restart"><scene>Restarting</scene></if>';
  for (const [source, said] of [
    [old, 'Restarting'],
    [`${old}<if data="session.reason" is="reconnect"><scene>No answer</scene></if>`, 'No answer'],
  ] as const) {
    act(() => setLook(look('hills', { shutdown: source })));
    const cover = openCover(lost);
    await pass(0);
    expect(words()).toBe(said);
    act(() => cover.end());
  }
});
