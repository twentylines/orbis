import { prefersReducedMotion } from './motion-setting';

const colours = [
  '--desktop-surface',
  '--desktop-pane-surface',
  '--desktop-menu-surface',
  '--desktop-menu-muted',
  '--desktop-chrome',
  '--desktop-dock-surface',
  '--desktop-home-surface',
  '--desktop-chrome-opaque',
  '--desktop-ink',
  '--desktop-muted',
  '--desktop-accent',
  '--desktop-action',
  '--desktop-action-ink',
  '--desktop-action-hover',
  '--desktop-action-active',
  '--desktop-positive',
  '--desktop-negative',
  '--desktop-warning',
  '--desktop-info',
  '--desktop-focus',
  '--desktop-panel-dark',
  '--desktop-preset-tint',
  '--desktop-chrome-ink',
  '--desktop-line',
  '--desktop-edge',
  '--desktop-highlight',
  '--desktop-log-background',
  '--desktop-warning-fill',
  '--desktop-warning-ink',
  '--desktop-danger-fill',
  '--desktop-danger-ink',
  '--workspace-heading-ink',
  '--workspace-heading-shadow',
  '--desktop-action-rgb',
  '--desktop-chrome-rgb',
  '--desktop-wallpaper-shade-start-alpha',
  '--desktop-wallpaper-shade-end-alpha',
];
const registered = new Set<string>();
let motion: Animation | null = null;
let modeFade: ViewTransition | undefined;
let paletteIdentity: string | undefined;

export function readAppearanceColours(element: Element): Record<string, string> {
  const style = getComputedStyle(element);
  const scene = [
    ...colours,
    '--desktop-pane-filter',
    '--desktop-glass-filter',
    '--desktop-chrome-filter',
    '--desktop-pane-status-background',
    '--desktop-status-background',
    '--desktop-wallpaper-tint',
    '--orbis-auth-opacity',
  ];
  return Object.fromEntries(scene.map((name) => [name, style.getPropertyValue(name).trim()] as const).filter(([, value]) => value));
}

export function registerAppearanceColours() {
  if (typeof globalThis.CSS?.registerProperty !== 'function') return false;
  for (const name of colours) {
    if (registered.has(name)) continue;
    const channels = name.endsWith('-rgb');
    const scalar = name.endsWith('-alpha');
    CSS.registerProperty({
      name,
      syntax: channels ? '<number>#' : scalar ? '<number>' : '<color>',
      inherits: true,
      initialValue: channels ? '0, 0, 0' : scalar ? '0' : 'transparent',
    });
    registered.add(name);
  }
  return true;
}

export function appearanceColourFrames(before: Record<string, string>, after: Record<string, string>) {
  const changed = colours.filter((name) => before[name] !== after[name]);
  if (!changed.length) return null;
  const frame = (values: Record<string, string>) => Object.fromEntries(changed.map((name) => [name, values[name]]));
  return [frame(before), frame(after)];
}

export function transitionAppearance(apply: () => void, animate: boolean, identity?: string, mode?: 'light' | 'dark', preset?: string) {
  const root = document.documentElement;
  // A preset replaces the wallpaper and the whole palette. Interpolating
  // inherited properties would repaint every glass surface on every frame.
  const sceneChanged = (mode !== undefined && root.dataset.desktopMode !== mode) || (preset !== undefined && root.dataset.desktopPreset !== preset);
  if ((!sceneChanged || modeFade) && identity !== undefined && identity === paletteIdentity) return;
  paletteIdentity = identity;
  if (modeFade) {
    modeFade.skipTransition();
    modeFade = undefined;
    delete root.dataset.orbisModeFade;
  }
  // WebKit snapshots can drop live backdrop filters until the transition
  // ends. Keep its glass composited and animate the shared palette in place.
  const liveGlass = globalThis.CSS?.supports?.('-webkit-backdrop-filter', 'blur(1px)');
  if (sceneChanged && !liveGlass) {
    motion?.cancel();
    motion = null;
    delete root.dataset.orbisPaletteMotion;
    // Commit every colour at once, then blend the two complete frames.
    const commit = () => {
      if (typeof requestAnimationFrame === 'function') {
        const revision = String(Number(root.dataset.orbisModeSwitch ?? '0') + 1);
        root.dataset.orbisModeSwitch = revision;
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (root.dataset.orbisModeSwitch === revision) delete root.dataset.orbisModeSwitch;
          }),
        );
      }
      apply();
    };
    if (animate && !prefersReducedMotion() && !document.hidden && typeof document.startViewTransition === 'function') {
      root.dataset.orbisModeFade = 'true';
      try {
        const fade = document.startViewTransition(() => {
          if (modeFade === fade) commit();
        });
        modeFade = fade;
        const done = () => {
          if (modeFade !== fade) return;
          modeFade = undefined;
          delete root.dataset.orbisModeFade;
        };
        void fade.finished.then(done, done);
        return;
      } catch {
        delete root.dataset.orbisModeFade;
      }
    }
    commit();
    return;
  }
  if (!animate || prefersReducedMotion() || typeof root.animate !== 'function' || !registerAppearanceColours()) {
    motion?.cancel();
    motion = null;
    delete root.dataset.orbisPaletteMotion;
    apply();
    return;
  }
  // Animate live colours so glass can keep sampling the wallpaper behind it.
  const before = readAppearanceColours(root);
  motion?.cancel();
  motion = null;
  apply();
  if (prefersReducedMotion()) {
    delete root.dataset.orbisPaletteMotion;
    return;
  }
  const after = readAppearanceColours(root);
  const frames = appearanceColourFrames(before, after);
  if (!frames) {
    delete root.dataset.orbisPaletteMotion;
    return;
  }
  root.dataset.orbisPaletteMotion = 'true';
  const animation = root.animate(frames, { duration: 260, easing: 'cubic-bezier(.2, 0, .2, 1)' });
  animation.id = 'orbis-palette';
  motion = animation;
  void animation.finished.then(
    () => {
      if (motion !== animation) return;
      motion = null;
      delete root.dataset.orbisPaletteMotion;
    },
    () => undefined,
  );
}
