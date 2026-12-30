import { afterEach, expect, test, vi } from 'vitest';
import { carriedHomeBootstrap, carriedHomeKey, carryHome, dropCarriedHome, homeIsCarried } from './carried-home';

const start = () => new Function(carriedHomeBootstrap)();
const home = (markup: string) => Object.assign(document.createElement('div'), { className: 'home', innerHTML: markup });

afterEach(() => {
  sessionStorage.clear();
  for (const node of document.querySelectorAll('div[data-orbis-carried-home]')) node.remove();
  document.documentElement.removeAttribute('data-orbis-carried-home');
  vi.useRealTimers();
});

test('the next page starts with the Home of this one, and lets go of it once', async () => {
  await carryHome(home('<h1>Good evening</h1><img src="/wallpapers/a.webp">'));
  start();
  expect(document.querySelector('div[data-orbis-carried-home] .home')).toHaveTextContent('Good evening');
  expect(document.documentElement).toHaveAttribute('data-orbis-carried-home');
  expect(sessionStorage.getItem(carriedHomeKey)).toBeNull();
  expect(homeIsCarried()).toBe(true);
  dropCarriedHome();
  expect(homeIsCarried()).toBe(false);
});

test('an old Home, or one with code in it, is never shown', async () => {
  await carryHome(home('<p>Old</p>'));
  const kept = JSON.parse(sessionStorage.getItem(carriedHomeKey) ?? '');
  sessionStorage.setItem(carriedHomeKey, JSON.stringify({ ...kept, at: Date.now() - 60_000 }));
  start();
  expect(homeIsCarried()).toBe(false);
  for (const html of ['<img src="x" onerror="1">', '<script>1</script>', '<a href=" javascript:1">x</a>', '<iframe srcdoc="x"></iframe>']) {
    sessionStorage.setItem(carriedHomeKey, JSON.stringify({ at: Date.now(), styles: [], html }));
    start();
    expect(homeIsCarried()).toBe(false);
  }
  sessionStorage.setItem(carriedHomeKey, JSON.stringify({ at: Date.now(), styles: ['https://elsewhere/a.css'], html: '<p>x</p>' }));
  start();
  expect(homeIsCarried()).toBe(false);
});

test('a page that never gets ready does not stay hidden behind it', async () => {
  vi.useFakeTimers();
  await carryHome(home('<p>Home</p>'));
  start();
  expect(homeIsCarried()).toBe(true);
  vi.advanceTimersByTime(12_000);
  expect(homeIsCarried()).toBe(false);
  expect(document.documentElement).not.toHaveAttribute('data-orbis-carried-home');
});
