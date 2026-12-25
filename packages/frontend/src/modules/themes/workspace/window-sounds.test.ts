import { expect, test } from 'bun:test';
import { soundOfChange } from './window-sounds';

const window = (instance: string, state = {}) => ({ instance, minimised: false, maximised: false, ...state });

test('every change of the windows has its sound, and nothing else has', () => {
  const [home, apps] = [window('home'), window('apps')];
  expect(soundOfChange([home], [home])).toBe(null);
  expect(soundOfChange([home], [apps, home])).toBe('window.open');
  expect(soundOfChange([home, apps], [home])).toBe('window.close');
  expect(soundOfChange([home], [window('home', { minimised: true })])).toBe('window.minimise');
  expect(soundOfChange([window('home', { minimised: true })], [home])).toBe('window.restore');
  expect(soundOfChange([home], [window('home', { maximised: true })])).toBe('window.maximise');
  expect(soundOfChange([window('home', { maximised: true })], [home])).toBe('window.restore');
});
