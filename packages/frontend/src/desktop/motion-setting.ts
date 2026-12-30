export const themeMoves = () => typeof document !== 'undefined' && document.documentElement.dataset.orbisMotion === 'theme';

/** With "theme" the active theme moves things itself, so Orbis does not. */
export function prefersReducedMotion() {
  const motion = typeof document === 'undefined' ? undefined : document.documentElement.dataset.orbisMotion;
  if (motion === 'reduced' || motion === 'theme') return true;
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}
