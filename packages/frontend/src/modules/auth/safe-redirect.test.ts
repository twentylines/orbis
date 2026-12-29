import { expect, test } from 'bun:test';
import { isSafeRedirect } from './safe-redirect';

const leads = (from: string, to: string) => isSafeRedirect(to, new URL(from) as unknown as Location);

test('a sign-in leads on to a private app beside the dashboard and to nobody else', () => {
  const dashboard = 'https://orbis.example-tailnet.ts.net/login';
  expect(leads(dashboard, 'https://orbis.example-tailnet.ts.net:21003/album?page=2')).toBe(true);
  expect(leads(dashboard, 'https://notes.example-tailnet.ts.net/')).toBe(true);
  expect(leads('https://orbis.example-tailnet.ts.net:8443/login', 'https://orbis.example-tailnet.ts.net/')).toBe(true);
  for (const other of [
    'https://orbis.example-tailnet.ts.net/settings',
    'http://orbis.example-tailnet.ts.net:21003/',
    'https://orbis.other-tailnet.ts.net:21003/',
    'https://user@orbis.example-tailnet.ts.net:21003/',
    'https://example.com/',
    'javascript:alert(1)',
  ])
    expect(leads(dashboard, other)).toBe(false);
  expect(leads('http://orbis.example-tailnet.ts.net/login', 'https://orbis.example-tailnet.ts.net:21003/')).toBe(false);
});

test('names at home stay as they were', () => {
  expect(leads('http://orbis.lan/login', 'http://photos.orbis.lan/')).toBe(true);
  expect(leads('http://orbis.lan/login', 'http://orbis.lan:8080/')).toBe(false);
  expect(leads('http://orbis.lan/login', 'https://orbis.example-tailnet.ts.net:21003/')).toBe(false);
});
