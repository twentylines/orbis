import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { holdSetting } from './reveal-setting';
import { settingsCatalogue } from './settings-catalogue';

let resized: () => void;
const scrolled = vi.fn();
const entry = settingsCatalogue.find(({ id }) => id === 'tailscale');

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      live = true;
      constructor(report: () => void) {
        resized = () => this.live && report();
      }
      observe() {}
      disconnect() {
        this.live = false;
      }
    },
  );
  document.body.innerHTML = '<div id="root"><div><section id="setting-tailscale"><button type="button">Refresh</button></section></div></div>';
  Element.prototype.scrollIntoView = scrolled;
});
afterEach(() => {
  scrolled.mockReset();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

it('keeps an opened setting in place while what stands above it loads, until the person does something', () => {
  const root = document.getElementById('root');
  if (!root || !entry) throw new Error('The page is missing.');
  const stop = holdSetting(root, entry);
  resized();
  expect(scrolled).not.toHaveBeenCalled();
  resized();
  expect(scrolled).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event('wheel'));
  resized();
  expect(scrolled).toHaveBeenCalledTimes(1);
  stop();
});
