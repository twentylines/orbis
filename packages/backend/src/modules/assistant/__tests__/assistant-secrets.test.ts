import { it, expect } from 'vitest';
import { Secrets } from '../assistant-secrets';
import { hideSecretsDeep } from '../../agent-access/agent-secrets';
import { protectOutput, privateOutput } from '@/common/private-output';

it('keeps XML keys, JSON settings, bearer headers and generated passwords private', () => {
  const store = new Secrets();
  const value = 'marker/+?=hello world';
  const key = store.capture(`<ApiKey>${value}</ApiKey>`, 'sonarr:store');
  expect(key).toBe('<ApiKey>{{secret:ApiKey}}</ApiKey>');
  const data = store.clean({ fields: [{ name: 'apiKey', value }], password: 'second-marker', text: 'Bearer some-other-key' }, 'sonarr:store');
  expect(JSON.stringify(data)).not.toMatch(/marker|some-other-key/);
  const variants = [value, encodeURIComponent(value), Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url')];
  const release = protectOutput((text) => store.mask(text, true));
  try {
    for (const variant of variants) {
      expect(store.mask(variant)).toBe('{{secret:ApiKey}}');
      expect(privateOutput(variant)).toBe('[hidden]');
    }
  } finally {
    release();
  }
  const token = store.generate('password', 'photos:store');
  const copy = new Secrets(store.serialize());
  const name = token.slice(9, -2);
  expect(copy.reveal(name)).toHaveLength(32);
  expect(copy.reveal(name)).toBeUndefined();
  expect(copy.reveal('ApiKey')).toBeUndefined();
  const input = { app: 'prowlarr:store', headers: { 'x-api-key': '{{secret:ApiKey}}' } };
  expect(copy.references('app_request', input).transfer).toBe(true);
  expect(() => copy.forPeer('app_request', { headers: { '{{secret:ApiKey}}': 'unused' } })).toThrow('field names');
  expect(copy.references('app_request', { ...input, app: 'sonarr:store' }).transfer).toBe(false);
  expect(copy.resolve('app_request', input)).toEqual({ ...input, headers: { 'x-api-key': value } });
  expect(() => copy.resolve('run_on_server', { command: 'echo {{secret:ApiKey}}' })).toThrow();
  expect(() => copy.resolve('run_in_app', { stdin: '{{secret:missing}}' })).toThrow();
});

it('shows the colours and sizes of a theme, and still hides real tokens', () => {
  const theme = JSON.stringify(
    {
      tokens: { accent: '#0a246a', radius: 0, font: 'assets/flint.woff2', glass: false },
      schemes: [{ id: 'night', name: 'Night', tokens: { surface: '#101418' }, dark: { ink: '#fff' } }],
    },
    null,
    2,
  );
  const files = { 'theme.json': theme };
  expect(new Secrets().clean({ files })).toEqual({ files });
  expect(hideSecretsDeep({ files })).toEqual({ files });
  expect(hideSecretsDeep({ tokens: { accent: 'sk-real-one', radius: 4, github: 'ghp_real' } })).toEqual({
    tokens: { accent: '[hidden]', radius: 4, github: '[hidden]' },
  });
  expect(hideSecretsDeep({ tokens: { github: 'ghp_real' }, token: 'real' })).toEqual({ tokens: '[hidden]', token: '[hidden]' });
});

it('never substitutes short secrets inside another replacement', () => {
  const store = new Secrets();
  const ref = store.put('secretName', 'longer');
  for (const char of 'secrthidn') store.put('other', char);
  expect(store.mask('longer')).toBe(ref);
  expect(store.mask('longer', true)).toBe('[hidden]');
});

it('keeps qBittorrent torrents/info and app/preferences as JSON without learning their counts, flags or limits', () => {
  const store = new Secrets();
  const torrents = [{ name: 'ubuntu', seeders: 12, size: 1212, num_seeds: 12, seeding_time: 3600, ratio: 2, seeding: true, state: 'uploading' }];
  const preferences = {
    web_ui_secure_cookie_enabled: true,
    cookieSecure: true,
    web_ui_session_timeout: 3600,
    max_ratio: 2,
    seedRatio: 2,
    seed_ratio: '2',
    seedCriteria: 'ratio',
    apiKeyRequired: 'true',
    token_expires: 3600,
    tokenLifetime: '864000',
    cookieTTL: '100000',
    tokenType: 'bearer',
    apiKeyName: 'access',
    passwordLength: '12',
    secretCount: '123456',
    token_url: 'https://app.invalid',
    tokenEnabled: 'true',
    saltwater: 'fresh',
    unseeded: 'ubuntu',
  };
  for (const value of [torrents, preferences]) {
    const body = JSON.stringify(value);
    expect(store.capture(body)).toBe(body);
    expect(store.clean({ status: 200, body })).toEqual({ status: 200, body });
  }
  for (const line of [
    'cookieSecure: true',
    'token_expires=3600',
    'seed_ratio=2',
    'apiKeyRequired: "true"',
    'seeders=12',
    'seedCriteria=unlimited',
    'saltwater=brackish',
  ])
    expect(store.capture(line)).toBe(line);
  expect(store.mask('port 12, 1212, true, false, 3600, 2')).toBe('port 12, 1212, true, false, 3600, 2');
  expect(store.dirty).toBe(false);
});

it('distinguishes Prowlarr indexer and Sonarr downloadclient credentials from switches and seeding settings', () => {
  const store = new Secrets();
  const data = [
    {
      name: 'Prowlarr',
      fields: [
        { name: 'apiKey', value: 'indexer-credential' },
        { name: 'seedCriteria.seedRatio', value: 2 },
        { name: 'seedCriteria.seedTime', value: 3600 },
        { name: 'apiKeyRequired', value: 'true' },
      ],
    },
    {
      name: 'qBittorrent',
      implementation: 'QBittorrent',
      fields: [
        { name: 'host', value: 'qbittorrent' },
        { name: 'port', value: 8080 },
        { name: 'useSsl', value: false },
        { name: 'password', value: 'tiny' },
        { name: 'pin', value: '1234' },
      ],
    },
  ];
  const body = JSON.stringify(data);
  const result = JSON.parse(store.capture(body));
  expect(result[0].fields[0].value).toBe('{{secret:apiKey}}');
  expect(result[0].fields.slice(1)).toEqual(data[0]?.fields.slice(1));
  expect(result[1].fields.slice(0, 3)).toEqual(data[1]?.fields.slice(0, 3));
  expect(result[1].fields[3].value).toBe('{{secret:password}}');
  expect(result[1].fields[4].value).toBe('{{secret:pin}}');
  expect(store.mask('tiny 1234 12345 indexer-credential')).toBe('tiny 1234 12345 {{secret:apiKey}}');
  expect(store.clean({ seed: 'anchor-phrase', seedPhrase: 'orchard-phrase', password_salt: 'salt-value' })).toEqual({
    seed: '{{secret:seed}}',
    seedPhrase: '{{secret:seedPhrase}}',
    password_salt: '{{secret:password_salt}}',
  });
});

it('protects typed short values as words and preserves typed JSON numbers, booleans and other words', () => {
  const store = new Secrets();
  const pin = store.put('pin', '12');
  const flag = store.put('flag', 'true');
  const word = store.put('word', 'on');
  const data = { count: 12, enabled: true, other: 1212, note: 'on once 1212 true trueish 12', token: '12', value: 'true', port: 3123 };
  const expected = { ...data, note: [word, 'once 1212', flag, 'trueish', pin].join(' '), token: pin, value: flag };
  expect(JSON.parse(store.capture(JSON.stringify(data)))).toEqual(expected);
  expect(JSON.parse(store.mask(JSON.stringify(data)))).toEqual(expected);
  expect(store.mask('12 1212 one on', true)).toBe('[hidden] 1212 one [hidden]');
});

it('retains typed, generated and saved references as new captures displace the oldest unused ones', () => {
  const store = new Secrets();
  const typed = store.put('typed', 'a');
  const generated = store.generate('generated', 'photos:store');
  const saved = store.setting('token', 'keep-this-one');
  const old = store.setting('token', 'evict-this-one');
  store.retain(JSON.stringify({ messages: [{ text: saved }] }));
  const values = Array.from({ length: 300 }, (_, index) => ({ token: `token-value-${index}` }));
  const result = store.capture(JSON.stringify([{ note: 'echo token-value-0' }, ...values]));
  expect(result).not.toContain('token-value-');
  const copy = new Secrets(store.serialize());
  expect(JSON.parse(copy.serialize()).entries).toHaveLength(256);
  const resolve = (body: string) => copy.resolve('app_request', { body }).body;
  expect(resolve(typed)).toBe('a');
  expect(resolve(generated)).toHaveLength(32);
  expect(resolve(saved)).toBe('keep-this-one');
  expect(() => resolve(old)).toThrow('Unknown secret');
  expect(resolve(JSON.parse(result).at(-1).token)).toBe('token-value-299');
});

it('binds account secrets to one named action and field, including after reload', () => {
  const store = new Secrets();
  const ref = store.put('currentPassword', 'fixture-password', undefined, false, false, 'change_password');
  const saved = new Secrets(store.serialize());
  const input = { action: 'change_password', proof: { currentPassword: ref } };
  expect(saved.resolve('run_orbis_action', input).proof).toEqual({ currentPassword: 'fixture-password' });
  expect(() => saved.resolve('run_orbis_action', { ...input, action: 'change_username' })).toThrow();
  expect(() => saved.resolve('run_orbis_action', { ...input, proof: { newPassword: ref } })).toThrow();
  expect(() => saved.resolve('run_on_server', { stdin: ref })).toThrow();
  expect(() => saved.forPeer('app_request', { app: 'music:store', body: ref })).toThrow();
  expect(() => saved.resolve('run_orbis_action', { ...input, proof: { currentPassword: saved.put('other', 'unbound') } })).toThrow();
});
