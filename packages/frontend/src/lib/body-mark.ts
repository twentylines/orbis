import { useInsertionEffect } from 'react';

const held = new Map<string, number>();

/** Marks the body while one or more holders of the name are mounted. */
export function holdBodyMark(name: string) {
  const attribute = `data-has-${name}`;
  const count = (held.get(name) ?? 0) + 1;
  held.set(name, count);
  if (count === 1) document.body.setAttribute(attribute, '');
  return () => {
    const left = (held.get(name) ?? 1) - 1;
    if (left) return void held.set(name, left);
    held.delete(name);
    document.body.removeAttribute(attribute);
  };
}

/** Takes the place of body:has(), which Chrome checks again whenever anything is added to the page. The mark is there before any layout effect reads the page. */
export const useBodyMark = (name: string, on = true) => useInsertionEffect(() => (on ? holdBodyMark(name) : undefined), [name, on]);
