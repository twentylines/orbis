export type Rgb = readonly [number, number, number];
type Lch = readonly [lightness: number, chroma: number, hue: number];

export const isHex = (value: unknown): value is string => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
export const rgbOf = (hex: string): Rgb => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as unknown as Rgb;
export const hexOf = (rgb: readonly number[]) =>
  `#${rgb
    .slice(0, 3)
    .map((channel) =>
      Math.round(Math.min(255, Math.max(0, channel)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;

const linear = (channel: number) => {
  const unit = channel / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
};
const encoded = (unit: number) => 255 * (unit <= 0.0031308 ? unit * 12.92 : 1.055 * unit ** (1 / 2.4) - 0.055);

export function luminance(hex: string) {
  const [red, green, blue] = rgbOf(hex).map(linear) as unknown as Rgb;
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
export function contrast(first: string, second: string) {
  const [a, b] = [luminance(first), luminance(second)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
export function mixed(first: string, second: string, amount: number) {
  const [a, b] = [rgbOf(first), rgbOf(second)];
  return hexOf(a.map((channel, index) => channel * (1 - amount) + (b[index] ?? 0) * amount));
}

export function lchOf(rgb: Rgb): Lch {
  const [red, green, blue] = rgb.map(linear) as unknown as Rgb;
  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const b = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, Math.hypot(a, b), Math.atan2(b, a)];
}
function linearOf([lightness, chroma, hue]: Lch) {
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}
/** A colour the screen cannot show loses strength, never its hue or lightness. */
export function rgbFromLch([lightness, chroma, hue]: Lch): Rgb {
  const held = Math.min(1, Math.max(0, lightness));
  let strength = Math.max(0, chroma);
  for (let step = 0; step < 40; step += 1) {
    const channels = linearOf([held, strength, hue]);
    if (channels.every((channel) => channel >= -0.0005 && channel <= 1.0005)) break;
    strength *= 0.94;
  }
  return linearOf([held, strength, hue]).map((unit) => Math.round(encoded(Math.min(1, Math.max(0, unit))))) as unknown as Rgb;
}
export const hexFromLch = (colour: Lch) => hexOf(rgbFromLch(colour));

/** How far two hues are apart, in radians. */
export const hueDistance = (first: number, second: number) => Math.abs(Math.atan2(Math.sin(first - second), Math.cos(first - second)));
