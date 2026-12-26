import { expect, it } from 'vitest';
import { fits } from '../theme-fits';

it('checks the minor engine version before downloading a theme', () => {
  const release = { api: 1, engine: '1.3' };
  expect(fits(release).state).toBe('newer');
  expect(fits({ api: 1 }).state).toBe('works');
  expect(fits({ api: 1, engine: '1.02' }).state).toBe('blocked');
});
