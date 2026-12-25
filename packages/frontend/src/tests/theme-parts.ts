import { partInfo, states, type PartName, type StateName } from '@runtipi/common/schemas/theme/registry';
import { expect } from 'vitest';

export const parts = (name: PartName, root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>(`[part~="${name}"]`));

export function part(name: PartName, root?: ParentNode) {
  const [first] = parts(name, root);
  if (!first) throw new Error(`Nothing is named ${name}.`);
  return first;
}

/** jsdom does not know every selector of the contract, so each alternative is tried on its own. */
export const shows = (element: Element, state: StateName) =>
  states[state]
    .slice(4, -1)
    .split(',')
    .some((selector) => {
      try {
        return element.matches(selector);
      } catch {
        return false;
      }
    });

/** Checks that exactly these states of the part are on, among all states the contract gives it. */
export const expectStates = (name: PartName, element: Element, ...on: StateName[]) => {
  expect(`${name}: ${(partInfo(name)?.states ?? []).filter((state) => shows(element, state)).join(' ')}`).toBe(`${name}: ${on.join(' ')}`);
};
