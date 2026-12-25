import { lt, valid } from 'semver';

export const UNREADABLE_MINIMUM = 'The store asks for a minimum Orbis version that cannot be read.';

/** Stores are free text. A minimum that is no version blocks its own app and nothing else. */
export function minimumVersionProblem(current: string, minimum?: string | null): 'unreadable' | 'newer' | undefined {
  if (!minimum) return;
  if (!valid(minimum)) return 'unreadable';
  return valid(current) && lt(current, minimum) ? 'newer' : undefined;
}
