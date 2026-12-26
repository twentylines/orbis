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
  ['PIN=4821', 'PIN=[hidden]'],
  ['ADMIN_PIN: "4821", port 80', 'ADMIN_PIN: [hidden], port 80'],
  ['Your pairing PIN is 4821', 'Your pairing PIN is [hidden]'],
  ['PASSWORD=not-so-secret', 'PASSWORD=[hidden]'],
  ['Password is now set to Winter24', 'Password is now set to [hidden]'],
  ['the password is hunter2', 'the password is [hidden]'],
  // qBittorrent
  [
    'The WebUI administrator password was not set. A temporary password is provided for this session: 3yvLvF3CS',
    'The WebUI administrator password was not set. A temporary password is provided for this session: [hidden]',
  ],
  ['temporary password is provided: xyz', 'temporary password is provided: [hidden]'],
  // File Browser
  ["User 'admin' initialized with randomly generated password: _aB3xyz", "User 'admin' initialized with randomly generated password: [hidden]"],
  ["Randomly generated password for user 'admin': 8f3Kd", "Randomly generated password for user 'admin': [hidden]"],
  // Pi-hole
  ['Assigning random password: k2Jd9s', 'Assigning random password: [hidden]'],
  // Jenkins
  [
    'jenkins  | Please use the following password to proceed to installation:\njenkins  | \njenkins  | 2f064d3663814887964b682940572567\njenkins  | \n',
    'jenkins  | Please use the following password to proceed to installation:\njenkins  | \njenkins  | [hidden]\njenkins  | \n',
  ],
  // Elasticsearch
  [
    'Password for the elastic user (reset with `bin/reset -u elastic`):\n  L*z+p3',
    'Password for the elastic user (reset with `bin/reset -u elastic`):\n  [hidden]',
  ],
])('hides what an app calls a secret by itself: %s', (text, shown) => {
  expect(hideSecrets(text)).toBe(shown);
});

it.each([
  'password is incorrect',
  'The password is required.',
  'password: must be at least 8 characters',
  'API key is missing, set one in the settings',
  'invalid token: expired at 10:30',
  'FATAL:  password authentication failed for user "postgres"',
  'secret key was not found: check the config file',
  'pinned version: 5',
  'shipping: 4821',
  'GPIO pins: 4',
  'web  | password:\nweb  | Listening on port 80',
])('leaves a sentence about a secret readable: %s', (text) => {
  expect(hideSecrets(text)).toBe(text);
});

it('stays fast on a long line without a secret', () => {
  const started = performance.now();
  hideSecrets('password for '.repeat(20_000));
  hideSecrets('x'.repeat(256 * 1024));
  expect(performance.now() - started).toBeLessThan(2000);
});

it('keeps a reason short, plain and free of secrets', () => {
  expect(failureReason('Error: Port 8096 is already in use.')).toBe('Port 8096 is already in use.');
  expect(failureReason('\u001b[31mno space left on device\u001b[0m\r\n')).toBe('no space left on device');
  expect(failureReason(undefined)).toBeUndefined();
  expect(failureReason(' ')).toBeUndefined();
  const long = failureReason('ß😀'.repeat(400), {});
  expect(long).toHaveLength(600);
  expect(long).toMatch(/^[^…]{200}…[^…]{399}$/);
  expect(failureReason(`Install failed: ${'x'.repeat(2000)} port 53 is taken`)).toMatch(/^Install failed: x+…x+ port 53 is taken$/);
});

it('hides secrets before it cuts a log down to its newest whole lines', () => {
  const lines = Array.from({ length: 200 }, (_, index) => `web  | ${index} uses p@ss word/1`);
  const log = failureLog(lines.join('\n'), { OTHER: 'value' }, settings);
  expect(log?.length).toBeLessThanOrEqual(3000);
  expect(log).toMatch(/^web {2}\| \d+ uses \[hidden\]\n/);
  expect(log).toMatch(/199 uses \[hidden\]$/);
  expect(log).not.toContain('word');
});
