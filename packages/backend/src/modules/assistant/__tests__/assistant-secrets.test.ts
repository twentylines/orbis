import { it, expect } from 'vitest';
import { Secrets } from '../assistant-secrets';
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
  expect(copy.references('app_request', { ...input, app: 'sonarr:store' }).transfer).toBe(false);
  expect(copy.resolve('app_request', input)).toEqual({ ...input, headers: { 'x-api-key': value } });
  expect(() => copy.resolve('run_on_server', { command: 'echo {{secret:ApiKey}}' })).toThrow();
  expect(() => copy.resolve('run_in_app', { stdin: '{{secret:missing}}' })).toThrow();
});

it('never substitutes short secrets inside another replacement', () => {
  const store = new Secrets();
  const ref = store.put('secretName', 'longer');
  for (const char of 'secrthidn') store.put('other', char);
  expect(store.mask('longer')).toBe(ref);
  expect(store.mask('longer', true)).toBe('[hidden]');
});
