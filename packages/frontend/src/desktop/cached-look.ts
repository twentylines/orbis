import { preferenceStorageKey, readCachedAppearance } from './appearance-cache';
import { readSystemColourMode } from './colour-mode';
import './preset-tints.css';

const ownColour = () => {
  try {
    const colour = JSON.parse(localStorage.getItem(preferenceStorageKey) ?? 'null')?.appearance?.themeColour;
    return typeof colour === 'string' && /^#[a-f0-9]{6}$/i.test(colour) ? colour : null;
  } catch {
    return null;
  }
};

/** Colour and motion as this browser last had them, for a page that stands in while Orbis cannot be asked. */
export function showCachedLook() {
  const { preset, mode, appearance } = readCachedAppearance();
  const root = document.documentElement;
  root.dataset.desktopPreset = preset;
  root.dataset.desktopMode = mode === 'system' ? readSystemColourMode() : mode;
  if (appearance?.lowEffects) root.dataset.orbisEffects = 'low';
  if (appearance?.lowEffects || appearance?.motion === 'reduced') root.dataset.orbisMotion = 'reduced';
  root.style.setProperty('--desktop-preset-tint', ownColour() ?? 'var(--desktop-base-preset-tint)');
}
