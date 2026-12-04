import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { ThemeSoundEngine, createBrowserSoundTransport } from '@/modules/interface-theme/theme-sound-engine';
import type { ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import { frameworkAssetUrl } from './framework-layout-view';

export function createFrameworkThemeSound(document: ThemeFrameworkDocument) {
  const sound = new ThemeSoundEngine(async (asset, signal) => {
    const response = await dashboardFetch(frameworkAssetUrl(document, asset.id), {
      credentials: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok || response.headers.get('Content-Type') !== asset.mime || response.headers.get('Content-Length') !== String(asset.bytes))
      throw new Error('Theme audio is unavailable');
    return response.arrayBuffer();
  }, createBrowserSoundTransport);
  sound.setTheme(document);
  return sound;
}
