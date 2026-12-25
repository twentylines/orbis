import type { SoundName } from '@runtipi/common/schemas/theme/registry';
import type { PageWindow } from './page-workspace';

type Heard = Pick<PageWindow, 'instance' | 'minimised' | 'maximised'>;

/** What somebody hears when the open windows change. Several changes at once are one sound. */
export function soundOfChange(before: readonly Heard[], now: readonly Heard[]): SoundName | null {
  if (now.some(({ instance }) => !before.some((window) => window.instance === instance))) return 'window.open';
  if (before.some(({ instance }) => !now.some((window) => window.instance === instance))) return 'window.close';
  for (const window of now) {
    const last = before.find(({ instance }) => instance === window.instance);
    if (!last) continue;
    if (last.minimised !== window.minimised) return window.minimised ? 'window.minimise' : 'window.restore';
    if (last.maximised !== window.maximised) return window.maximised ? 'window.maximise' : 'window.restore';
  }
  return null;
}
