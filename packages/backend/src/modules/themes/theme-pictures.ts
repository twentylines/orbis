import { imageDimensionsFromData } from 'image-dimensions';

export const maximumPicture = 4 * 1024 * 1024;
const maximumSide = 8192;
const types = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as const;

/** Judged by its contents, because a name can say anything. */
export function pictureOf(data: Uint8Array): { type: string; width: number; height: number } | null {
  if (data.byteLength > maximumPicture) return null;
  try {
    const found = imageDimensionsFromData(data);
    if (!found || !Object.hasOwn(types, found.type)) return null;
    const { width, height } = found;
    if (![width, height].every((side) => Number.isInteger(side) && side > 0 && side <= maximumSide)) return null;
    return { type: types[found.type as keyof typeof types], width, height };
  } catch {
    return null;
  }
}
