export const maximumSound = 5 * 1024 * 1024;
export const maximumSeconds = 10;
/** Encoders pad the end of a sound a little. */
const tolerance = 0.25;

export const soundTypes = ['audio/wav', 'audio/mpeg', 'audio/ogg'] as const;
export type SoundFile = { type: (typeof soundTypes)[number]; seconds: number };

/** Says in words for the person who chose the file why it cannot be used. */
export class SoundProblem extends Error {}

const damaged = (kind: string) => new SoundProblem(`This ${kind} file is damaged or incomplete. Save it again, then choose the new file.`);
const text = (file: Buffer, at: number, length: number) => file.toString('latin1', at, at + length);

function wav(file: Buffer) {
  let bytesPerSecond = 0;
  for (let at = 12; at + 8 <= file.length; ) {
    const name = text(file, at, 4);
    const size = file.readUInt32LE(at + 4);
    const start = at + 8;
    if (name === 'fmt ' && size >= 16 && start + size <= file.length) {
      const format = file.readUInt16LE(start);
      const [channels, rate, bits] = [file.readUInt16LE(start + 2), file.readUInt32LE(start + 4), file.readUInt16LE(start + 14)];
      // Plain samples, also as decimals, in the A-law and µ-law form, or described by the longer header.
      if (![1, 3, 6, 7, 0xfffe].includes(format))
        throw new SoundProblem('This WAV file is compressed in a way browsers cannot play. Save it as MP3.');
      if (!channels || channels > 8 || rate < 8000 || rate > 192_000 || ![8, 16, 24, 32, 64].includes(bits)) throw damaged('WAV');
      bytesPerSecond = (channels * rate * bits) / 8;
    }
    if (name === 'data') {
      // Programs that write while recording leave the size open.
      const bytes = size && start + size <= file.length ? size : file.length - start;
      if (!bytesPerSecond || !bytes) throw damaged('WAV');
      return bytes / bytesPerSecond;
    }
    at = start + size + (size % 2);
  }
  throw damaged('WAV');
}

const bitrates = {
  newer: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  older: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const rates = [44_100, 48_000, 32_000];

/** One MPEG layer 3 frame, or null. */
function mpegFrame(file: Buffer, at: number) {
  if (at + 4 > file.length) return null;
  const header = file.readUInt32BE(at);
  const version = (header >>> 19) & 3;
  if (header >>> 21 !== 0x7ff || version === 1 || ((header >>> 17) & 3) !== 1) return null;
  const newer = version === 3;
  const bitrate = bitrates[newer ? 'newer' : 'older'][(header >>> 12) & 15];
  const base = rates[(header >>> 10) & 3];
  if (!bitrate || !base) return null;
  const rate = base / (newer ? 1 : version === 2 ? 2 : 4);
  const samples = newer ? 1152 : 576;
  return { bytes: Math.floor((samples / 8) * ((bitrate * 1000) / rate)) + ((header >>> 9) & 1), seconds: samples / rate };
}

function mpeg(file: Buffer) {
  let at = 0;
  while (text(file, at, 3) === 'ID3' && at + 10 <= file.length) {
    const size = [6, 7, 8, 9].reduce((sum, byte) => sum * 128 + ((file[at + byte] ?? 0) & 127), 0);
    at += 10 + size + ((file[at + 5] ?? 0) & 16 ? 10 : 0);
  }
  while (at < file.length && file[at] === 0) at++;
  const start = at;
  let frames = 0;
  let seconds = 0;
  let sound = 0;
  while (at < file.length) {
    const frame = mpegFrame(file, at);
    if (!frame) {
      at++;
      continue;
    }
    frames++;
    seconds += frame.seconds;
    sound += Math.min(frame.bytes, file.length - at);
    at += frame.bytes;
  }
  // Two bytes of anything can look like the start of a frame. In a real file nearly everything is one.
  if (frames < 2 || sound < (file.length - start) * 0.5) throw damaged('MP3');
  return seconds;
}

function ogg(file: Buffer) {
  let rate = 0;
  let skipped = 0;
  let stream: number | undefined;
  let last = 0n;
  for (let at = 0; at < file.length; ) {
    if (at + 27 > file.length || text(file, at, 4) !== 'OggS') throw damaged('OGG');
    const segments = file[at + 26] ?? 0;
    const body = at + 27 + segments;
    const end = body + file.subarray(at + 27, body).reduce((sum, size) => sum + size, 0);
    if (body > file.length || end > file.length) throw damaged('OGG');
    const serial = file.readUInt32LE(at + 14);
    if (stream === undefined) {
      stream = serial;
      if (text(file, body, 7) === '\x01vorbis' && end - body >= 30) rate = file.readUInt32LE(body + 12);
      else if (text(file, body, 8) === 'OpusHead' && end - body >= 19) {
        rate = 48_000;
        skipped = file.readUInt16LE(body + 10);
      } else throw new SoundProblem('This OGG file does not hold Vorbis or Opus sound. Save it as MP3.');
      if (rate < 8000 || rate > 192_000) throw damaged('OGG');
    } else if (serial !== stream) throw new SoundProblem('This OGG file holds more than one recording. Save the sound alone, or as MP3.');
    const position = file.readBigInt64LE(at + 6);
    if (position > last) last = position;
    at = end;
  }
  const seconds = (Number(last) - skipped) / rate;
  if (!(seconds > 0)) throw damaged('OGG');
  return seconds;
}

/** Judged by what is in the file. Its name and what the browser says about it do not count. */
export function readSound(file: Buffer): SoundFile {
  if (file.length > maximumSound)
    throw new SoundProblem(`This file is larger than ${maximumSound / 1024 / 1024} MB. Use a smaller one, for example an MP3.`);
  let sound: SoundFile;
  if (text(file, 0, 4) === 'RIFF' && text(file, 8, 4) === 'WAVE') sound = { type: 'audio/wav', seconds: wav(file) };
  else if (text(file, 0, 4) === 'OggS') sound = { type: 'audio/ogg', seconds: ogg(file) };
  else if (text(file, 0, 3) === 'ID3' || mpegFrame(file, 0)) sound = { type: 'audio/mpeg', seconds: mpeg(file) };
  else throw new SoundProblem('This is not a WAV, MP3 or OGG file.');
  if (sound.seconds > maximumSeconds + tolerance)
    throw new SoundProblem(
      `This sound is ${Math.max(maximumSeconds + 1, Math.round(sound.seconds))} seconds long. Use one of at most ${maximumSeconds} seconds.`,
    );
  return { type: sound.type, seconds: Math.round(sound.seconds * 100) / 100 };
}
