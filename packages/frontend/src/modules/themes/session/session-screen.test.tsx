import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setLook, type ThemeOfLook } from '../active-look';
import {
  afterCover,
  closeCover,
  coverSession,
  currentCover,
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

test('Skip and Escape end it at once and tell whoever covers the screen', () => {
  const skipped = vi.fn();
  act(() => void openCover(logout, skipped));
  fireEvent.click(screen.getByText('Skip'));
  expect(document.querySelector('dialog')).toBeNull();
  act(() => void openCover(logout, skipped));
  fireEvent(document.querySelector('dialog') as Element, new Event('cancel', { cancelable: true }));
  expect(document.querySelector('dialog')).toBeNull();
  expect(skipped).toHaveBeenCalledTimes(2);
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
