import type { PressedEntry } from './pressed';

const duration = 390;
const returnDuration = 305;

export function surfaceStyle(node: HTMLElement): Keyframe {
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

const captured = new WeakMap<HTMLElement, Keyframe>();

export function captureConfirmationOpener(opener: HTMLElement) {
  captured.set(opener, surfaceStyle(opener));
}

export function animateConfirmationSurface(
  panel: HTMLElement,
  opener: HTMLElement,
  { tall = false, entry, home = () => opener }: { tall?: boolean; entry?: PressedEntry; home?: () => HTMLElement } = {},
) {
  if (!captured.has(opener)) captureConfirmationOpener(opener);
  const start = entry?.surface ?? captured.get(opener);
  captured.delete(opener);
  if (!start || typeof panel.animate !== 'function') return;

  /** An entry of a menu that is gone is only a place next to its button. The way back may lead to another control. */
  let end = opener;
  const place = () => {
    const box = end.getBoundingClientRect();
    return entry && panel.dataset.state !== 'closed' ? new DOMRect(box.left + entry.left, box.top + entry.top, entry.width, entry.height) : box;
  };
  const origin = place();
  const target = panel.getBoundingClientRect();
  if (!origin.width || !origin.height || !target.width || !target.height) return;

  const finishStyle = surfaceStyle(panel);
  const surface = document.createElement('div');
  surface.className = 'orbis-confirmation-paint';
  surface.inert = true;
  surface.setAttribute('aria-hidden', 'true');
  panel.append(surface);

  const sync = () => {
    const button = end.isConnected ? place() : origin;
    const panelBox = panel.getBoundingClientRect();
    for (const [prefix, box] of [
      ['origin', button.width && button.height ? button : origin],
      ['target', panelBox],
    ] as const) {
      for (const edge of ['left', 'top', 'width', 'height'] as const) {
        surface.style.setProperty(`--${prefix}-${edge}`, `${box[edge]}px`);
      }
    }
    if (panel.dataset.state === 'closed') return;
    const pivot = Math.max(0, Math.min(button.left + button.width / 2 - panelBox.left, panelBox.width));
    surface.style.transformOrigin = `${pivot}px ${panel.dataset.placement === 'top' ? 'bottom' : 'top'}`;
  };
  sync();
  const bounds = { left: 'var(--target-left)', top: 'var(--target-top)', width: 'var(--target-width)', height: 'var(--target-height)' };
  const buttonBounds = {
    ...start,
    left: 'var(--origin-left)',
    top: 'var(--origin-top)',
    width: 'var(--origin-width)',
    height: 'var(--origin-height)',
  };
  const motion = surface.animate(
    [
      { ...buttonBounds, transform: 'scale(1)', easing: 'cubic-bezier(.2,.68,.25,1)' },
      {
        ...finishStyle,
        ...bounds,
        offset: 0.61,
        transform: 'scale(var(--orbis-confirm-overshoot, 1.035))',
        easing: 'cubic-bezier(0.22, 0.72, 0.36, 1)',
      },
      { ...finishStyle, ...bounds, transform: 'scale(.993)', offset: 0.84, easing: 'ease-out' },
      { ...finishStyle, ...bounds, transform: 'scale(1)' },
    ],
    { duration, fill: 'both' },
  );
  motion.id = 'orbis-confirmation-surface';
  const timing = { duration, fill: 'both' } as const;
  // The original glyph stays at the button. Never fly a copy of it through
  // the dialog or restore a stale label after a confirmed operation.
  const labelMotion = entry ? undefined : opener.animate([{ opacity: 1 }, { opacity: 0, offset: 0.16 }, { opacity: 0 }], timing);
  const content = Array.from(panel.children).filter((child) => child !== surface);
  const contentMotions = content.map((child) =>
    child.animate(
      [{ opacity: 0 }, { opacity: 0, offset: tall ? 0.44 : 0.18, easing: 'ease-out' }, { opacity: 1, offset: tall ? 0.8 : 0.59 }, { opacity: 1 }],
      timing,
    ),
  );
  const motions = [motion, ...(labelMotion ? [labelMotion] : []), ...contentMotions];

  const restoreOpener = () => {
    surface.remove();
  };
  const returns: Animation[] = [];
  const observer = new MutationObserver(() => {
    if (panel.dataset.state !== 'closed') {
      if (!returns.length) return;
      for (const part of returns.splice(0)) part.cancel();
      for (const part of motions) part.play();
      surface.style.removeProperty('transform-origin');
      sync();
      panel.setAttribute('data-confirmation-travel', '');
      return;
    }
    if (returns.length) return;
    end = home();
    // A page change can resize the open panel right before dismissal.
    // Reattach the painted layer at the live bounds before sampling it.
    panel.setAttribute('data-confirmation-travel', '');
    sync();
    // Start at the current painted bounds, even if Cancel interrupted expansion.
    // Reversing the opening spring would play its slow settling tail first.
    const { left, top, width, height } = surface.getBoundingClientRect();
    const from = { ...surfaceStyle(surface), left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` };
    const labelOpacity = getComputedStyle(end).opacity;
    const opacity = content.map((child) => getComputedStyle(child).opacity);
    for (const part of motions) part.pause();
    surface.style.transformOrigin = 'center';
    const timing = { duration: returnDuration, fill: 'both' } as const;
    const back = entry || end !== opener ? { ...buttonBounds, ...surfaceStyle(end) } : buttonBounds;
    const shrink = surface.animate(
      [
        { ...from, transform: 'scale(1)', easing: 'cubic-bezier(.32,.47,.35,1)' },
        { ...back, transform: 'scale(.91)', offset: 0.64, easing: 'cubic-bezier(.2,.7,.3,1)' },
        { ...back, transform: 'scale(1.035)', offset: 0.82, easing: 'ease-out' },
        { ...back, transform: 'scale(1)' },
      ],
      timing,
    );
    shrink.id = 'orbis-confirmation-return';
    // Hand the final bounce to the live control, including its current icon.
    returns.push(surface.animate([{ opacity: 1, offset: 0.49 }, { opacity: 0, offset: 0.64 }, { opacity: 0 }], timing));
    returns.push(
      shrink,
      end.animate(
        [
          { opacity: labelOpacity, scale: '1' },
          { opacity: 0, scale: '.91', offset: 0.49 },
          { opacity: 1, scale: '.91', offset: 0.64, easing: 'ease-out' },
          { opacity: 1, scale: '1.035', offset: 0.82, easing: 'ease-out' },
          { opacity: 1, scale: '1' },
        ],
        timing,
      ),
    );
    content.forEach((child, index) => {
      returns.push(child.animate([{ opacity: opacity[index] }, { opacity: 0 }], { duration: tall ? 36 : 72, fill: 'both', easing: 'ease-out' }));
    });
  });
  observer.observe(panel, { attributes: true, attributeFilter: ['data-state'] });
  motion.onfinish = () => {
    if (panel.dataset.state === 'open') panel.removeAttribute('data-confirmation-travel');
  };
  panel.style.setProperty('--orbis-confirmation-return-time', `${returnDuration}ms`);
  panel.setAttribute('data-confirmation-painting', '');
  panel.setAttribute('data-confirmation-travel', '');
  return {
    sync: () => {
      if (surface.isConnected && !returns.length) sync();
    },
    dispose: () => {
      observer.disconnect();
      for (const part of [...motions, ...returns]) part.cancel();
      panel.removeAttribute('data-confirmation-painting');
      panel.removeAttribute('data-confirmation-travel');
      panel.style.removeProperty('--orbis-confirmation-return-time');
      restoreOpener();
    },
  };
}
