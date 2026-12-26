import type { Who } from './active-look';

export const expectedKey = 'orbis-theme-expected';
export const readExpected = (): Partial<Record<Who, boolean>> & { last?: Who } => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(expectedKey) ?? '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
};
/** Whose theme this browser showed last. Undefined when it was the look of Orbis. */
export const lastSeen = () => {
  const { last, ...expected } = readExpected();
  return last && expected[last] ? last : undefined;
};
