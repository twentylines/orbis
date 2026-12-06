import { appearanceColourFrames, readAppearanceColours, registerAppearanceColours } from '@/desktop/theme-motion';
import { wallpaperFadeDuration } from '@/desktop/wallpaper-transition';

const imageProperties = ['objectFit', 'objectPosition', 'filter', 'transform', 'transformOrigin'] as const;
const timing = { duration: wallpaperFadeDuration, easing: 'cubic-bezier(.22,.61,.36,1)', fill: 'forwards' as const };

function wallpaperImage(layer: HTMLElement | null) {
  const image =
    layer?.querySelector<HTMLImageElement>('img[data-wallpaper-displayed="true"]') ?? layer?.querySelector<HTMLImageElement>('img:last-of-type');
  return image?.complete && image.naturalWidth ? image : null;
}

export async function transitionSessionAppearance(shell: HTMLElement, desktop: HTMLElement, reduced: boolean, signal?: AbortSignal) {
  const surface = shell.closest<HTMLElement>('.orbis-startup');
  if (!surface || signal?.aborted) return;
  const animate = !reduced && typeof shell.animate === 'function';
  const colourMotion = animate && registerAppearanceColours();
  const before = readAppearanceColours(surface);
  const after = readAppearanceColours(desktop);
  const sourceLayer = surface.querySelector<HTMLElement>(':scope > .desktop-wallpaper-layer');
  const targetLayer = desktop.querySelector<HTMLElement>(':scope > .desktop-wallpaper-layer');
  const oldImage = wallpaperImage(sourceLayer);
  const targetImage = wallpaperImage(targetLayer);
  const targetImageStyle = targetImage && getComputedStyle(targetImage);
  const oldImageStyle = oldImage && getComputedStyle(oldImage);
  const sameImage =
    oldImage &&
    targetImage &&
    oldImageStyle &&
    targetImageStyle &&
    (oldImage.currentSrc || oldImage.src) === (targetImage.currentSrc || targetImage.src) &&
    imageProperties.every((name) => oldImageStyle[name] === targetImageStyle[name]);
  const layers = ['shade', 'dim'].flatMap((name) => {
    const from = sourceLayer?.querySelector<HTMLElement>(`.desktop-wallpaper-${name}`);
    const to = targetLayer?.querySelector<HTMLElement>(`.desktop-wallpaper-${name}`);
    if (!from || !to) return [];
    const before = getComputedStyle(from);
    const after = getComputedStyle(to);
    return [
      {
        name,
        element: from,
        background: after.background,
        colours:
          before.backgroundImage === 'none' && after.backgroundImage === 'none' && before.backgroundColor !== after.backgroundColor
            ? [before.backgroundColor, after.backgroundColor]
            : null,
      },
    ];
  });
  const motions: Animation[] = [];
  let incoming: HTMLImageElement | undefined;
  let release: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cancel = () => {
    for (const motion of motions) motion.cancel();
    incoming?.remove();
    release();
  };
  const play = (element: HTMLElement, frames: Keyframe[]) => {
    if (animate) motions.push(element.animate(frames, timing));
  };

  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (!sameImage && sourceLayer && targetImage && targetImageStyle) {
      // Select the same loaded resource (including custom wallpaper's existing blob URL).
      incoming = targetImage.cloneNode(false) as HTMLImageElement;
      delete incoming.dataset.wallpaperDisplayed;
      Object.assign(incoming.style, Object.fromEntries(imageProperties.map((name) => [name, targetImageStyle[name]])), { opacity: '0' });
      sourceLayer.insertBefore(incoming, sourceLayer.querySelector('.desktop-wallpaper-shade'));
      if (typeof incoming.decode === 'function') {
        let budget: ReturnType<typeof setTimeout> | undefined;
        const decoded = await Promise.race([
          incoming.decode().then(
            () => true,
            () => false,
          ),
          stopped,
          new Promise<false>((resolve) => {
            budget = setTimeout(() => resolve(false), 260);
          }),
        ]).finally(() => clearTimeout(budget));
        if (signal?.aborted) return;
        if (!decoded && !(incoming.complete && incoming.naturalWidth)) {
          incoming.remove();
          incoming = undefined;
        }
      }
    }

    const palette = colourMotion && appearanceColourFrames(before, after);
    if (palette) play(surface, palette);
    const tint = after['--desktop-surface'];
    const authOpacity = before['--orbis-auth-opacity'];
    const orbColour = tint && (authOpacity ? `rgb(from ${tint} r g b / ${authOpacity})` : tint);
    if (orbColour && before['--desktop-surface'] !== tint) {
      play(shell, [{ backgroundColor: getComputedStyle(shell).backgroundColor }, { backgroundColor: orbColour }]);
    }
    const replacesWallpaper = Boolean(incoming) || (!targetImage && targetLayer?.dataset.wallpaperState === 'unavailable');
    if (incoming) play(incoming, [{ opacity: 0 }, { opacity: 1 }]);
    if (replacesWallpaper && oldImage && (!incoming || targetImageStyle?.objectFit !== 'cover')) play(oldImage, [{ opacity: 1 }, { opacity: 0 }]);
    for (const layer of layers) {
      if (layer.colours)
        play(
          layer.element,
          layer.colours.map((backgroundColor) => ({ backgroundColor })),
        );
    }
    const start = surface.ownerDocument.timeline?.currentTime;
    if (typeof start === 'number') for (const motion of motions) motion.startTime = start;
    if (motions.length) await Promise.allSettled(motions.map((motion) => motion.finished));
    if (signal?.aborted) return;

    for (const [name, value] of Object.entries(after)) surface.style.setProperty(name, value);
    for (const name of ['desktopMode', 'desktopPreset', 'desktopWallpaper'] as const) {
      if (desktop.dataset[name]) surface.dataset[name] = desktop.dataset[name];
    }
    const background = getComputedStyle(desktop).backgroundColor;
    surface.style.setProperty('--orbis-session-background', background);
    if (orbColour && before['--desktop-surface'] !== tint) shell.style.backgroundColor = orbColour;
    for (const layer of layers) {
      surface.style.setProperty(`--orbis-session-${layer.name}`, layer.background);
      layer.element.style.background = layer.background;
    }
    if (replacesWallpaper && oldImage) {
      oldImage.style.opacity = '0';
      delete oldImage.dataset.wallpaperDisplayed;
    }
    if (incoming) {
      incoming.style.opacity = '1';
      incoming.dataset.wallpaperDisplayed = 'true';
    }
    for (const motion of motions) motion.cancel();
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
