import type { Sky } from '@runtipi/common/schemas/weather';
import { smooth } from './spring';

const chance = (seed: number) => {
  const value = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
};
const wave = (at: number) => 0.5 + 0.5 * Math.sin(at * Math.PI * 2);
/** Something that falls through all rows, and is gone for a while before it comes again. */
const falling = (column: number, row: number, time: number, speed: number, rows: number) => ((time * speed + chance(column) * rows) % rows) - row;

const [a = 0, b = 0, r = 0, s = 0, z = 0, w = 0] = [...'abrszw'].map((letter) => letter.charCodeAt(0));

/** How bright a dot of the sign is that moves by itself. */
export function moves(kind: number, column: number, row: number, time: number) {
  if (kind === a) return 0.25 + 0.75 * wave(time / 2.4);
  if (kind === b) return 0.25 + 0.75 * wave(time / 2.4 + 0.5);
  if (kind === r) {
    const behind = (time * 1.7 + chance(column) - (row - 4) / 3) % 1;
    return 0.12 + 0.88 * smooth(0.5, 1, 1 - (behind < 0 ? behind + 1 : behind));
  }
  if (kind === s) return 0.15 + 0.85 * smooth(0.35, 0.9, wave(time / 2.6 - row / 6 + chance(column) / 2));
  if (kind === z) {
    const since = time % 3.4;
    return 0.3 + 0.7 * Math.max(Math.exp(-since * 2.2), since > 0.34 ? Math.exp(-(since - 0.34) * 3) : 0);
  }
  if (kind === w) return 0.35 + 0.65 * wave(time / 4 + column / 14 + row / 5);
  return 1;
}

/** The weather in the free dots around the sign, always quieter than what is written. */
export function fallsHere(sky: Sky, day: boolean, column: number, row: number, time: number, columns: number) {
  if (sky === 'rain' || sky === 'storm') {
    if (chance(column * 3.7) > 0.46) return 0;
    const behind = falling(column, row, time, 13 + 5 * chance(column + 9), 15);
    return behind < 0 || behind > 2.6 ? 0 : 0.56 * (1 - behind / 2.6);
  }
  if (sky === 'snow') {
    const sway = Math.round(column + Math.sin(time * 0.8 + row * 0.7) * 0.9);
    if (chance(sway * 5.3) > 0.4) return 0;
    const near = Math.abs(falling(sway, row, time, 2.1 + 1.3 * chance(sway + 4), 11));
    return near > 0.85 ? 0 : 0.62 * (1 - near / 0.85);
  }
  if (sky === 'clear' && !day) {
    const seed = column * 7 + row * 131;
    return chance(seed) > 0.075 ? 0 : 0.7 * smooth(0.3, 1, wave(time / (2.4 + 3 * chance(seed + 1)) + chance(seed + 2)));
  }
  if (sky === 'clear') {
    const from = Math.hypot((column - columns / 2) * 0.5, (row - 3) * 1.4);
    return 0.36 * smooth(0.72, 1, wave(from / 13 - time / 3.2)) * Math.max(0, 1 - from / 46);
  }
  if (sky === 'fog') return 0.34 * smooth(0.35, 1, wave(column / 26 + (row % 2 ? time : -time) / 7 + row / 4));
  // Clouds that drift by, one far behind the other.
  const near = Math.sin(column / 7.3 - time * 0.42) + Math.sin(column / 4.1 - time * 0.6 + 2) * 0.55;
  const top = 3.2 - near * 1.7;
  return (sky === 'partly' ? 0.2 : 0.3) * smooth(0, 2.2, row - top + 1);
}
