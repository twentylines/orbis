import { Secrets } from '../../assistant/assistant-secrets';
import { expect, it } from 'vitest';
import { apiPath } from '../agent-api';
import { checkInput } from '../agent-input';
import { hideCredentials, hidePaths, hideSecretLines, hideSecretsDeep, hideSecretSettings, onlyPlace, restoreSecretLines } from '../agent-secrets';

it('hides settings by declared type and by name, and leaves the rest readable', () => {
  expect(
    hideSecretSettings({ PIN: 'a', API_TOKEN: 'b', USER: 'c', EMPTY_PASSWORD: '', port: 80 }, [{ env_variable: 'PIN', type: 'password' }]),
  ).toEqual({ PIN: '[hidden]', API_TOKEN: '[hidden]', USER: 'c', EMPTY_PASSWORD: '[hidden]', port: 80 });
  expect(hideSecretsDeep({ a: [{ password: 'x', name: 'y' }], seed: 1 })).toEqual({ a: [{ password: '[hidden]', name: 'y' }], seed: '[hidden]' });
});

it.each([
  ['https://me:pw@nas.test/a', 'https://[hidden]@nas.test/a'],
  ['https://token@nas.test', 'https://[hidden]@nas.test'],
  ['postgres://me:p/w?x@db:5432/orbis', 'postgres://[hidden]@db:5432/orbis'],
  ['See https://nas.test:8443/view?token=abc&x=1 now', 'See https://nas.test:8443/view?[hidden] now'],
  ['https://nas.test/#access=abc', 'https://nas.test/#[hidden]'],
  ['https://discord.test/api/webhooks/1234/aB3dE6gH9jK2mN5pQ8sT', 'https://discord.test/api/webhooks/1234/[hidden]'],
  ['https://hc.test/ping/3f2b8c1e-0a1b-4c2d-8e3f-1234567890ab', 'https://hc.test/ping/[hidden]'],
  ['GET /files?X-Amz-Signature=abc&passive=true', 'GET /files?X-Amz-Signature=[hidden]&passive=true'],
  ['GET /api/x?api_key=abc&page=2', 'GET /api/x?api_key=[hidden]&page=2'],
  ['https://github.com/ibuildthecloud/some-app-with-a-long-name-2', 'https://github.com/ibuildthecloud/some-app-with-a-long-name-2'],
  ['https://medium.test/@author/post', 'https://medium.test/@author/post'],
  ['nginx:1.27@sha256:abc // plain text', 'nginx:1.27@sha256:abc // plain text'],
])('keeps the place and hides the secret of %s', (text, hidden) => {
  expect(hideCredentials(text)).toBe(hidden);
  expect(hideCredentials(hidden)).toBe(hidden);
  expect(hideSecretsDeep([{ url: text }])).toEqual([{ url: hidden }]);
});

it.each([
  ['GET https://nas.test/s/Ab3x 200', 'GET https://nas.test/s/[hidden] 200'],
  ['"GET /s/secretword HTTP/1.1" 200', '"GET /s/[hidden] HTTP/1.1" 200'],
  ['"POST /api/v2/items/42?x=1 HTTP/1.1"', '"POST /api/v2/items/42?x=1 HTTP/1.1"'],
  ['Listening on http://0.0.0.0:8096/web/index.html', 'Listening on http://0.0.0.0:8096/web/index.html'],
  ['see https://cloud.test/public/holiday/x9Kq and /data/x9Kq', 'see https://cloud.test/public/[hidden]/[hidden] and /data/x9Kq'],
])('leaves of a path only plain words in %s', (text, hidden) => {
  expect(hidePaths(text)).toBe(hidden);
  expect(hidePaths(hidden)).toBe(hidden);
});

it.each([
  ['https://cam.test:8443/short', 'https://cam.test:8443/[hidden]'],
  ['https://me:pw@cam.test', 'https://cam.test/[hidden]'],
  ['https://cam.test/?a=b', 'https://cam.test/[hidden]'],
  ['https://cam.test', 'https://cam.test'],
  ['/icons/x9Kq.png', '[hidden]'],
  [null, null],
])('says of the saved address %s only where it leads', (saved, place) => {
  expect(onlyPlace(saved)).toBe(place);
});

it('hides secret lines and puts them back after an edit', () => {
  const saved =
    'services:\n  db:\n    environment:\n      DB_PASSWORD: hunter2\n      FROM_ENV_PASSWORD: ${DB}\n      - API_KEY=abc\n      URL: postgres://me:pw@db/x';
  const hidden = hideSecretLines(saved);
  expect(hidden).not.toMatch(/hunter2|abc|:pw@/);
  expect(hidden).toContain('${DB}');
  expect(restoreSecretLines(`${hidden}\n      NEW: 1`, saved)).toBe(`${saved}\n      NEW: 1`);
});

it('refuses to guess which saved secret belongs to a hidden line', () => {
  const saved = 'PASSWORD=one\nPASSWORD=two';
  expect(() => restoreSecretLines(hideSecretLines(saved), saved)).toThrow('full value');
  expect(() => restoreSecretLines('TOKEN=[hidden]', saved)).toThrow('full value');
});

it('never lets a value add its own path', () => {
  expect(apiPath('/apps/:urn/x', { urn: 'demo:store' }, { page: 2, search: 'a&b' })).toBe('/api/apps/demo:store/x?page=2&search=a%26b');
  expect(apiPath('/marketplace/:id', { id: '../auth/password' })).toBe('/api/marketplace/..%2Fauth%2Fpassword');
  for (const id of ['', '.', '..', undefined]) expect(() => apiPath('/marketplace/:id', { id })).toThrow('not valid');
});

it('explains wrong options by name', () => {
  const rules = {
    app: { type: 'string', pattern: '^a:b$' },
    lines: { type: 'integer', maximum: 5 },
    show: { type: 'array', items: { type: 'string', enum: ['x'] } },
  } as const;
  expect(checkInput(undefined, rules)).toEqual({});
  expect(checkInput({ app: 'a:b', lines: 5, show: ['x'] }, rules, ['app'])).toMatchObject({ lines: 5 });
  expect(() => checkInput({}, rules, ['app'])).toThrow('"app" is required');
  expect(() => checkInput({ app: 'c' }, rules)).toThrow('"app" must be valid');
  expect(() => checkInput({ lines: 6 }, rules)).toThrow('"lines" must be a whole number from 0 to 5');
  expect(() => checkInput({ show: ['y'] }, rules)).toThrow('one of x');
  expect(() => checkInput({ constructor: 1 }, rules)).toThrow('not known');
  expect(() => checkInput([], rules)).toThrow('must be an object');
});

it.each([
  '{"SMTP_PASS":"marker","apiKey":"123","DB_PASSWORD":false,"pwd":42,"credentials":[{"value":"marker"}]}',
  'auth:\n  passwd: marker\n  pin: 42\n  credentials:\n    value: marker\n  private key: |\n    marker\n    marker',
  'export SMTP_PASS=marker\nAPI_KEY=123\nAPP_KEY=marker\nDB_PASSWORD=false',
  '[app]\npass = marker\npwd = 123\napi key = marker\nsecret = false',
  '[app]\nprivate_key = """marker\nmarker"""\ntoken = ["marker", "marker"]\ncredentials = {user = "marker"}',
  'postgres://marker:pw@localhost:5432/db',
  'user:marker@host',
  'url=//user:marker@host',
  '[credentials]\nuser=marker\n[normal]\nmode=passive',
  'credentials:\n- marker\n- marker',
  'config: {pass: marker, pwd: 123}',
])('uses the same private fields in app data, MCP and paired answers for %s', (text) => {
  for (const value of [new Secrets().capture(text), hideSecretLines(text), hideSecretsDeep({ text })]) {
    expect(JSON.stringify(value)).not.toMatch(/marker|123|42|false/);
  }
});

it('does not expose short, typed or structured secrets or confuse similar words', () => {
  const ordinary = { passive: 'a', compass: 2, keyboard: true, pinned: 'b' };
  const data = { pin: 1234, token: false, password: null, APP_KEY: ['private'], pwd: { nested: 'private' }, pass: 'x' };
  for (const clean of [(value: unknown) => new Secrets().clean(value), hideSecretsDeep]) {
    expect(clean(ordinary)).toEqual(ordinary);
    expect(clean('passive=a\ncompass=2\nkeyboard=true\npinned=b')).toBe('passive=a\ncompass=2\nkeyboard=true\npinned=b');
    for (const [key, value] of Object.entries(data)) expect(clean({ [key]: value })).not.toEqual({ [key]: value });
  }
});
