import { expect, it } from 'vitest';
import { readBack } from '../read-back';

it('checks only requested settings, including nested values and whole lists', async () => {
  const before = { appearance: { mode: 'dark', tint: 1 }, order: [1, 2] };
  const wanted = { appearance: { mode: 'dark' }, order: [1, 2] };
  expect(await readBack(wanted, before, async () => before)).toMatchObject({
    verified: true,
    changed: false,
    current: wanted,
    message: expect.stringMatching(/Nothing changed/),
  });
  expect(await readBack(wanted, before, async () => ({ ...before, order: [2, 1] }))).toMatchObject({ verified: false, changed: true });
  expect(await readBack(wanted, before, async () => ({}))).toMatchObject({ verified: false });
});
it('does not claim a failed read or return credentials', async () => {
  expect(
    await readBack({ port: 3 }, {}, async () => {
      throw new Error('secret');
    }),
  ).toMatchObject({ verified: false });
  const result = await readBack({ password: 'raw' }, {}, async () => ({ password: 'raw', extra: 'private' }));
  expect(result).toMatchObject({ verified: true, current: { password: '[hidden]' } });
  expect(JSON.stringify(result)).not.toMatch(/raw|private/);
});
