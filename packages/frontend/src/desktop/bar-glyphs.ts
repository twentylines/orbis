import type { Sky } from '@runtipi/common/schemas/weather';

/** Five by seven, one row per byte. */
const letters: Record<string, string> = {
  0: '0E11111111110E',
  1: '040C040404040E',
  2: '0E11010204081F',
  3: '0E11010601110E',
  4: '02060A121F0202',
  5: '1F101E0101110E',
  6: '0608101E11110E',
  7: '1F010204080808',
  8: '0E11110E11110E',
  9: '0E11110F01020C',
  '%': '18190204081303',
  A: '0E11111F111111',
  B: '1E11111E11111E',
  C: '0E11101010110E',
  D: '1E11111111111E',
  E: '1F10101E10101F',
  F: '1F10101E101010',
  G: '0E11101711110F',
  H: '1111111F111111',
  I: '0E04040404040E',
  J: '0702020202120C',
  K: '11121418141211',
  L: '1010101010101F',
  M: '111B1515111111',
  N: '11191513111111',
  O: '0E11111111110E',
  P: '1E11111E101010',
  Q: '0E11111115120D',
  R: '1E11111E141211',
  S: '0F10100E01011E',
  T: '1F040404040404',
  U: '1111111111110E',
  V: '11111111110A04',
  W: '11111115151B11',
  X: '11110A040A1111',
  Y: '11110A04040404',
  Z: '1F01020408101F',
};

const glyph = (letter: string): string[] | undefined => {
  if (letter === ':') return ['.', '.', '#', '.', '#', '.', '.'];
  if (letter === '-') return ['...', '...', '...', '###', '...', '...', '...'];
  if (letter === '°') return ['###', '#.#', '###', '...', '...', '...', '...'];
  if (letter === ' ') return Array(7).fill('...');
  return letters[letter]?.match(/../g)?.map((row) => [4, 3, 2, 1, 0].map((bit) => ((Number.parseInt(row, 16) >> bit) & 1 ? '#' : '.')).join(''));
};

/** The rows of a text, or nothing when a letter of it cannot be drawn with these dots. */
export function dotText(text: string): string[] | undefined {
  const plain = text
    .normalize('NFD')
    .replace(/\p{M}|\./gu, '')
    .toUpperCase();
  const glyphs = [...plain].map(glyph);
  if (!glyphs.length || glyphs.some((rows) => !rows)) return undefined;
  return Array.from({ length: 7 }, (_, row) => glyphs.map((rows) => rows?.[row]).join('.'));
}

/** Whether a text ends with another one, so that only its beginning has to be added. */
export const endsWithDots = (long: readonly string[], short: readonly string[]) =>
  long.length === short.length && long.every((row, index) => row.length > (short[index]?.length ?? 0) && row.endsWith(short[index] ?? ' '));

export const dotSigns = {
  done: ['........#', '.......##', '......##.', '#....##..', '##..##...', '.####....', '..##.....'],
  failed: ['##...##', '###.###', '.#####.', '..###..', '.#####.', '###.###', '##...##'],
  suspend: ['..##...', '.##....', '##.....', '##.....', '###...#', '.#####.', '..###..'],
  restart: ['..###.#', '.#...##', '#...###', '#......', '#.....#', '.#...#.', '..###..'],
  poweroff: ['...#...', '.#.#.#.', '#..#..#', '#.....#', '#.....#', '.#...#.', '..###..'],
  line: ['.', '.', '.', '#', '.', '.', '.'].map((row) => row.repeat(21)),
  point: ['.', '.', '.', '#', '.', '.', '.'],
} satisfies Record<string, string[]>;

/** `a` and `b` shine in turns, `r` and `s` fall as rain and snow, `z` strikes, `w` drifts by. */
const weatherSigns: Record<string, string[]> = {
  day: ['....a....', '.b.....b.', '...###...', 'a..###..a', '...###...', '.b.....b.', '....a....'],
  night: ['..###...a', '.##......', '##....b..', '##.......', '##......a', '.##..##..', '..####...'],
  partly: ['......a....', '...b.....b.', '.....###...', '..###.###.a', '.####.###..', '#########..', '#########..'],
  partlyNight: ['......####.', '.....##....', '..###.##...', '.#####.##..', '########.#.', '#########..', '...........'],
  cloudy: ['...........', '....###....', '..######...', '.########..', '###########', '###########', '...........'],
  fog: ['.wwwwwww...', '...........', '...wwwwwwww', '...........', 'wwwwwwww...', '...........', '..wwwwwww..'],
  rain: ['...###.....', '.######....', '##########.', '##########.', '..r..r..r..', '..r..r..r..', '..r..r..r..'],
  snow: ['...###.....', '.######....', '##########.', '##########.', '.s...s...s.', '...s...s...', '.s...s...s.'],
  storm: ['...###.....', '.######....', '##########.', '##########.', 'r...zz...r.', 'r..zz....r.', 'r...z....r.'],
};

export function dotWeather(sky: Sky, day: boolean, text: string) {
  const sign = weatherSigns[sky === 'clear' ? (day ? 'day' : 'night') : sky === 'partly' && !day ? 'partlyNight' : sky] ?? [];
  const letters = dotText(text);
  return letters && sign.map((row, index) => `${row}....${letters[index]}`);
}
