import type { ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';

export type FrameworkShellPalette = {
  colours: ThemeFrameworkDocument['tokens']['colours'];
  font: string;
  backgroundInk: string;
  shape: ThemeFrameworkDocument['tokens']['shape'];
  variants: string;
};
export type FrameworkShellAppearance = { mode: 'inherit' | 'default' } | { mode: 'framework'; palette: FrameworkShellPalette };
export const frameworkDefaultRequested = 'orbis-framework-default-requested';

export function frameworkVariantTokens(components: ThemeFrameworkDocument['components']) {
  return components
    .filter(({ variant }) => variant !== 'standard')
    .map(({ id, variant }) => `${id}:${variant}`)
    .join(' ');
}

const properties = [
  '--desktop-base-ink',
  '--desktop-base-muted',
  '--desktop-base-surface',
  '--desktop-base-chrome',
  '--desktop-base-chrome-rgb',
  '--desktop-base-panel-dark',
  '--desktop-base-accent',
  '--desktop-base-focus',
  '--desktop-base-negative',
  '--desktop-base-action',
  '--desktop-base-action-rgb',
  '--desktop-base-action-ink',
  '--desktop-base-preset-tint',
  '--desktop-wallpaper-base',
  '--desktop-line',
  '--desktop-edge',
  '--desktop-highlight',
  '--workspace-heading-ink',
  '--workspace-heading-shadow',
  '--orbis-framework-font',
  '--orbis-framework-background-ink',
  '--orbis-framework-radius',
  '--orbis-framework-border',
] as const;

function channels(hex: string) {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
}

export function applyFrameworkShellPalette(root: HTMLElement, palette: FrameworkShellPalette | null) {
  if (!palette) {
    if (root.dataset.orbisFramework !== 'true') return;
    for (const property of properties) root.style.removeProperty(property);
    delete root.dataset.orbisFramework;
    delete root.dataset.frameworkVariants;
    return;
  }
  const { surface, ink, muted, background, accent, danger, focus } = palette.colours;
  const accentChannels = channels(accent);
  const tint = channels(surface)
    .map((channel, index) => Math.round(channel * 0.7 + (accentChannels[index] ?? 0) * 0.3))
    .join(', ');
  const chrome = channels(background)
    .map((channel, index) => Math.round(channel * 0.17 + (accentChannels[index] ?? 0) * 0.14))
    .join(', ');
  const action = accentChannels.map((channel) => Math.min(104, Math.round(channel * 0.48))).join(', ');
  const values: Record<(typeof properties)[number], string> = {
    '--desktop-base-ink': ink,
    '--desktop-base-muted': muted,
    '--desktop-base-surface': `rgba(${channels(surface).join(', ')}, 0.96)`,
    '--desktop-base-chrome': `rgba(${chrome}, 0.82)`,
    '--desktop-base-chrome-rgb': chrome,
    '--desktop-base-panel-dark': `rgba(${chrome}, 0.96)`,
    '--desktop-base-accent': accent,
    '--desktop-base-focus': focus,
    '--desktop-base-negative': danger,
    '--desktop-base-action': `rgb(${action})`,
    '--desktop-base-action-rgb': action,
    '--desktop-base-action-ink': '#ffffff',
    '--desktop-base-preset-tint': `rgb(${tint})`,
    '--desktop-wallpaper-base': background,
    '--desktop-line': `color-mix(in srgb, ${ink} 22%, transparent)`,
    '--desktop-edge': `color-mix(in srgb, ${ink} 16%, transparent)`,
    '--desktop-highlight': 'transparent',
    '--workspace-heading-ink': palette.backgroundInk,
    '--workspace-heading-shadow': `color-mix(in srgb, ${background} 88%, transparent)`,
    '--orbis-framework-font': palette.font,
    '--orbis-framework-background-ink': palette.backgroundInk,
    '--orbis-framework-radius': `${palette.shape.radius}px`,
    '--orbis-framework-border': `${palette.shape.borderWidth}px`,
  };
  for (const [name, value] of Object.entries(values)) root.style.setProperty(name, value);
  root.dataset.orbisFramework = 'true';
  root.dataset.frameworkVariants = palette.variants;
}
