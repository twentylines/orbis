const duration = 360;

const textStyle = [
  'color',
  'display',
  'font',
  'line-height',
  'letter-spacing',
  'white-space',
  'text-align',
  'text-transform',
  'align-items',
  'justify-content',
  'gap',
  'padding',
  'margin',
  'transform',
  'visibility',
] as const;

function copyAppearance(source: Element, copy: HTMLElement | SVGElement) {
  const style = getComputedStyle(source);
  for (const property of textStyle) copy.style.setProperty(property, style.getPropertyValue(property));
  copy.removeAttribute('id');
}

function surfaceStyle(node: HTMLElement): Keyframe {
  const style = getComputedStyle(node);
  return {
    backgroundColor: style.backgroundColor,
    borderColor: style.borderColor,
    borderWidth: style.borderWidth,
    borderRadius: style.borderRadius,
    boxShadow: style.boxShadow,
    backdropFilter: style.backdropFilter === 'none' ? 'blur(0px) saturate(1)' : style.backdropFilter,
  };
}

const captured = new WeakMap<HTMLElement, { label: HTMLElement; style: Keyframe }>();

export function captureConfirmationOpener(opener: HTMLElement) {
  const rect = opener.getBoundingClientRect();
  const label = opener.cloneNode(true) as HTMLElement;
  const originals = opener.querySelectorAll('*');
  const copies = label.querySelectorAll<HTMLElement | SVGElement>('*');
  copyAppearance(opener, label);
  copies.forEach((copy, index) => {
    copyAppearance(originals.item(index), copy);
  });

  Object.assign(label.style, {
    position: 'absolute',
    inset: '50% auto auto 50%',
    transform: 'translate(-50%, -50%)',
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    boxSizing: 'border-box',
    margin: '0',
    background: 'none',
    borderColor: 'transparent',
    boxShadow: 'none',
    outline: 'none',
    transition: 'none',
  });

  const style = surfaceStyle(opener);
  label.style.borderWidth = String(style.borderWidth);
  captured.set(opener, { label, style });
}

export function animateConfirmationSurface(panel: HTMLElement, opener: HTMLElement) {
  if (!captured.has(opener)) captureConfirmationOpener(opener);
  const start = captured.get(opener);
  captured.delete(opener);
  if (!start || typeof panel.animate !== 'function') return;

  const origin = opener.getBoundingClientRect();
  const target = panel.getBoundingClientRect();
  if (!origin.width || !origin.height || !target.width || !target.height) return;

  const finishStyle = surfaceStyle(panel);
  const surface = document.createElement('div');
  surface.className = 'orbis-confirmation-paint';
  surface.inert = true;
  surface.setAttribute('aria-hidden', 'true');
  surface.append(start.label);
  panel.append(surface);

  const sync = () => {
    const button = opener.isConnected ? opener.getBoundingClientRect() : origin;
    const panelBox = panel.getBoundingClientRect();
    for (const [prefix, box] of [
      ['origin', button.width && button.height ? button : origin],
      ['target', panelBox],
    ] as const) {
      for (const edge of ['left', 'top', 'width', 'height'] as const) {
        surface.style.setProperty(`--${prefix}-${edge}`, `${box[edge]}px`);
      }
    }
    const pivot = Math.max(0, Math.min(button.left + button.width / 2 - panelBox.left, panelBox.width));
    surface.style.transformOrigin = `${pivot}px bottom`;
  };
  sync();
  const bounds = { left: 'var(--target-left)', top: 'var(--target-top)', width: 'var(--target-width)', height: 'var(--target-height)' };
  const motion = surface.animate(
    [
      {
        ...start.style,
        left: 'var(--origin-left)',
        top: 'var(--origin-top)',
        width: 'var(--origin-width)',
        height: 'var(--origin-height)',
        transform: 'scale(1)',
        easing: 'cubic-bezier(0.35, 0.25, 0.3, 1)',
      },
      {
        ...finishStyle,
        ...bounds,
        offset: 0.76,
        transform: 'scale(1.025)',
        easing: 'cubic-bezier(0.22, 0.72, 0.36, 1)',
      },
      { ...finishStyle, ...bounds, transform: 'scale(1)' },
    ],
    { duration, fill: 'both' },
  );
  motion.id = 'orbis-confirmation-surface';
  const timing = { duration, fill: 'both' } as const;
  const labelMotion = start.label.animate([{ opacity: 1 }, { opacity: 1, offset: 0.13 }, { opacity: 0, offset: 0.44 }, { opacity: 0 }], timing);
  const contentMotions = Array.from(panel.children)
    .filter((child) => child !== surface)
    .map((child) =>
      child.animate([{ opacity: 0 }, { opacity: 0, offset: 0.4, easing: 'ease-out' }, { opacity: 1, offset: 0.77 }, { opacity: 1 }], timing),
    );
  const motions = [motion, labelMotion, ...contentMotions];

  const restoreOpener = () => {
    surface.remove();
    opener.removeAttribute('data-confirmation-source');
  };
  const observer = new MutationObserver(() => {
    if (panel.dataset.state !== 'closed') return;
    const current = Number(motion.currentTime ?? 0);
    panel.style.setProperty('--orbis-confirmation-return-time', `${current}ms`);
    if (current <= 0) {
      restoreOpener();
      return;
    }
    panel.setAttribute('data-confirmation-travel', '');
    for (const part of motions) {
      part.currentTime = current;
      part.reverse();
    }
  });
  observer.observe(panel, { attributes: true, attributeFilter: ['data-state'] });
  motion.onfinish = () => {
    panel.removeAttribute('data-confirmation-travel');
    if (motion.playbackRate < 0) restoreOpener();
  };
  panel.setAttribute('data-confirmation-painting', '');
  panel.setAttribute('data-confirmation-travel', '');
  opener.setAttribute('data-confirmation-source', '');
  return {
    sync: () => {
      if (surface.isConnected) sync();
    },
    dispose: () => {
      observer.disconnect();
      for (const part of motions) part.cancel();
      panel.removeAttribute('data-confirmation-painting');
      panel.removeAttribute('data-confirmation-travel');
      panel.style.removeProperty('--orbis-confirmation-return-time');
      restoreOpener();
    },
  };
}
