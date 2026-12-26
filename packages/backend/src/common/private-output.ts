const masks = new Set<(text: string) => string>();

export function protectOutput(mask: (text: string) => string) {
  masks.add(mask);
  return () => masks.delete(mask);
}

export function privateOutput(text: string) {
  let safe = text;
  for (const mask of masks) safe = mask(safe);
  return safe;
}
