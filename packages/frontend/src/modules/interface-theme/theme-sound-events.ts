import type { FrameworkSoundEventId } from '@runtipi/common/schemas/theme-framework-registry';

const listeners = new Set<(event: FrameworkSoundEventId) => void>();

export function publishThemeSound(event: FrameworkSoundEventId) {
  for (const listener of listeners) listener(event);
}

export function subscribeThemeSound(listener: (event: FrameworkSoundEventId) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
