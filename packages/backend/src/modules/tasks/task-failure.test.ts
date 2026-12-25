import { expect, it } from 'vitest';
import { failureLog, failureReason, hideSecrets } from './task-failure';

const settings = {
  DB_PASSWORD: 'p@ss word/1',
  PIN: '4821',
  ADMIN_TOKEN: 'abc',
  SERVICE_LABEL: 'my-label',
  DEBUG: 'true',
  port: 8080,
  domain: 'cloud.example',
};

it('hides everything that was set for the app, however it is written', () => {
  const text = 'login with p@ss word/1, url p%40ss%20word%2F1, token abc on cloud.example:8080 for my-label, debug true';
  expect(hideSecrets(text, settings)).toBe('login with [hidden], url [hidden], token [hidden] on cloud.example:8080 for [hidden], debug true');
  expect(hideSecrets('8080 in use', { PORT_WEB: '8080', port: 8080 })).toBe('8080 in use');
});

it.each([
  ['Generated admin password: hunter2-long', 'Generated admin password: [hidden]'],
  ['Your initial password is "correct horse"', 'Your initial password is [hidden]'],
  ['{"api_key":"k-123","user":"bob"}', '{"api_key":[hidden],"user":"bob"}'],
  ['connecting to postgres://bob:pw@db:5432/app', 'connecting to postgres://[hidden]@db:5432/app'],
  ['Authorization: Bearer abcdefghijkl', 'Authorization: Bearer [hidden]'],
  ['-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\nnext', '[hidden]\nnext'],
  ['password authentication failed for user "bob"', 'password authentication failed for user "bob"'],
])('hides what an app calls a secret by itself: %s', (text, shown) => {
  expect(hideSecrets(text)).toBe(shown);
});

it('keeps a reason short, plain and free of secrets', () => {
  expect(failureReason('Error: Port 8096 is already in use.')).toBe('Port 8096 is already in use.');
  expect(failureReason('\u001b[31mno space left on device\u001b[0m\r\n')).toBe('no space left on device');
  expect(failureReason(undefined)).toBeUndefined();
  expect(failureReason(' ')).toBeUndefined();
  const long = failureReason('ß😀'.repeat(400), {});
  expect(long).toHaveLength(600);
  expect(long).toMatch(/…$/);
});

it('hides secrets before it cuts a log down to its newest whole lines', () => {
  const lines = Array.from({ length: 200 }, (_, index) => `web  | ${index} uses p@ss word/1`);
  const log = failureLog(lines.join('\n'), { OTHER: 'value' }, settings);
  expect(log?.length).toBeLessThanOrEqual(3000);
  expect(log).toMatch(/^web {2}\| \d+ uses \[hidden\]\n/);
  expect(log).toMatch(/199 uses \[hidden\]$/);
  expect(log).not.toContain('word');
});
