import { crc32, deflateSync, inflateSync } from 'node:zlib';

type Rgb = readonly [number, number, number];
const most = 1024 * 1024;

/** A small png picture in other colours. One that is stored in a way themes hardly use comes back as it is. */
export function repaintPng(bytes: Uint8Array, paint: (rgb: Rgb) => Rgb): Uint8Array {
  const file = Buffer.from(bytes);
  const chunks: { type: string; data: Buffer }[] = [];
  try {
    for (let at = 8; at < file.length; ) {
      const length = file.readUInt32BE(at);
      const data = file.subarray(at + 8, at + 8 + length);
      if (data.length !== length) return bytes;
      chunks.push({ type: file.toString('latin1', at + 4, at + 8), data });
      at += length + 12;
    }
    const header = chunks[0]?.data;
    if (chunks[0]?.type !== 'IHDR' || !header) return bytes;
    const [width, height, kind] = [header.readUInt32BE(0), header.readUInt32BE(4), header[9]];
    if (header[8] !== 8 || header[12] !== 0 || width * height > most) return bytes;
    const known = new Map<number, Rgb>();
    const painted = (pixels: Buffer, at: number) => {
      const key = pixels.readUIntBE(at, 3);
      const next = known.get(key) ?? paint([key >> 16, (key >> 8) & 255, key & 255]);
      known.set(key, next);
      pixels.set(next, at);
    };
    const palette = chunks.findIndex(({ type }) => type === 'PLTE');
    if (kind === 3 && palette > 0) {
      const colours = Buffer.from(chunks[palette]?.data ?? []);
      for (let at = 0; at + 2 < colours.length; at += 3) painted(colours, at);
      chunks[palette] = { type: 'PLTE', data: colours };
    } else if (kind === 2 || kind === 6) {
      const step = kind === 6 ? 4 : 3;
      const line = width * step + 1;
      const packed = Buffer.concat(chunks.filter(({ type }) => type === 'IDAT').map(({ data }) => data));
      const pixels = inflateSync(packed, { maxOutputLength: line * height });
      if (pixels.length !== line * height) return bytes;
      unfilter(pixels, line, step);
      for (let row = 0; row < height; row += 1) for (let at = row * line + 1; at < (row + 1) * line; at += step) painted(pixels, at);
      const first = chunks.findIndex(({ type }) => type === 'IDAT');
      const others = chunks.filter(({ type }) => type !== 'IDAT');
      chunks.splice(0, chunks.length, ...others.slice(0, first), { type: 'IDAT', data: deflateSync(pixels, { level: 9 }) }, ...others.slice(first));
    } else return bytes;
  } catch {
    return bytes;
  }
  return Buffer.concat([
    file.subarray(0, 8),
    ...chunks.map(({ type, data }) => {
      const named = Buffer.concat([Buffer.from(type, 'latin1'), data]);
      const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
      length.writeUInt32BE(data.length);
      sum.writeUInt32BE(crc32(named));
      return Buffer.concat([length, named, sum]);
    }),
  ]);
}

/** Each line is stored as the difference to its neighbours. */
function unfilter(pixels: Buffer, line: number, step: number) {
  for (let start = 0; start < pixels.length; start += line) {
    const filter = pixels[start];
    pixels[start] = 0;
    for (let at = start + 1; at < start + line; at += 1) {
      const left = at - start > step ? (pixels[at - step] ?? 0) : 0;
      const up = start ? (pixels[at - line] ?? 0) : 0;
      const corner = start && at - start > step ? (pixels[at - line - step] ?? 0) : 0;
      let guess = 0;
      if (filter === 1) guess = left;
      if (filter === 2) guess = up;
      if (filter === 3) guess = (left + up) >> 1;
      if (filter === 4) {
        const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      pixels[at] = ((pixels[at] ?? 0) + guess) & 255;
    }
  }
}
