export function wav(seconds = 1, { rate = 8000, format = 1, declared = -1 } = {}) {
  const samples = Buffer.alloc(Math.round(seconds * rate));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + samples.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(format, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate, 28);
  head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(declared < 0 ? samples.length : declared, 40);
  return Buffer.concat([head, samples]);
}

/** Silent frames of 128 kbit/s at 44.1 kHz, each 1152 samples long. */
export function mp3(seconds = 1) {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0x00]);
  return Buffer.concat(Array.from({ length: Math.round((seconds * 44_100) / 1152) }, () => frame));
}

const page = (serial: number, position: number, body: Buffer) => {
  const head = Buffer.alloc(28);
  head.write('OggS', 0, 'latin1');
  head.writeBigInt64LE(BigInt(position), 6);
  head.writeUInt32LE(serial, 14);
  head[26] = 1;
  head[27] = body.length;
  return Buffer.concat([head, body]);
};
export function ogg(seconds = 1, { codec = 'vorbis', second = false } = {}) {
  const start = Buffer.alloc(30);
  start.write(codec === 'vorbis' ? '\x01vorbis' : codec, 0, 'latin1');
  start[11] = 1;
  start.writeUInt32LE(codec === 'vorbis' ? 44_100 : 0, 12);
  const rate = codec === 'vorbis' ? 44_100 : 48_000;
  return Buffer.concat([page(1, 0, start), page(second ? 2 : 1, Math.round(seconds * rate), Buffer.alloc(200))]);
}
