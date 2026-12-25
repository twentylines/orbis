import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { maximumSound, readSound, SoundProblem } from '../sound-file';
import { mp3, ogg, wav } from './sound.fixture';
import { png } from './theme-package.fixture';

describe('own sounds', () => {
  it('are known by their contents, with their length', () => {
    const tag = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 1, 0, ...new Uint8Array(128)]);
    expect(readSound(wav(2))).toEqual({ type: 'audio/wav', seconds: 2 });
    expect(readSound(wav(2, { declared: 0xffffffff })).seconds).toBe(2);
    expect(readSound(mp3(3))).toEqual({ type: 'audio/mpeg', seconds: 3 });
    expect(readSound(Buffer.concat([tag, mp3(3), Buffer.from('TAG'.padEnd(128))]))).toEqual({ type: 'audio/mpeg', seconds: 3 });
    expect(readSound(ogg(4))).toEqual({ type: 'audio/ogg', seconds: 4 });
    expect(readSound(ogg(4, { codec: 'OpusHead' })).seconds).toBeCloseTo(4, 1);
  });

  it.each([wav, mp3, ogg])('may take 10 seconds and no more: %o', (make) => {
    expect(readSound(make(10)).seconds).toBeCloseTo(10, 1);
    expect(() => readSound(make(11))).toThrow(/^This sound is 1[12] seconds long\. Use one of at most 10 seconds\.$/);
  });

  it.each([
    ['a page', Buffer.from('<script>alert(1)</script>'), 'This is not a WAV, MP3 or OGG file.'],
    ['a picture', png(), 'This is not a WAV, MP3 or OGG file.'],
    ['nothing', Buffer.alloc(0), 'This is not a WAV, MP3 or OGG file.'],
    ['a video in an OGG file', ogg(1, { codec: '\x80theora' }), 'does not hold Vorbis or Opus'],
    ['two recordings', ogg(1, { second: true }), 'more than one recording'],
    ['a cut OGG file', ogg().subarray(0, -1), 'damaged or incomplete'],
    ['a WAV file without sound', wav().subarray(0, 40), 'damaged or incomplete'],
    ['a WAV file for a telephone', wav(1, { format: 2 }), 'Save it as MP3.'],
    ['a page after the start of an MP3 file', Buffer.concat([mp3(0.1), Buffer.from('<html>'.repeat(4000))]), 'damaged or incomplete'],
    ['a large file', Buffer.alloc(maximumSound + 1), 'larger than 5 MB'],
  ])('refuse %s', (_what, file, message) => {
    expect(() => readSound(file)).toThrow(message);
  });

  it('never fail in another way on random bytes', () => {
    for (const start of [wav(0.01).subarray(0, 12), wav(0.01).subarray(0, 40), mp3(0.1), ogg().subarray(0, 70), Buffer.from('ID3')])
      for (let round = 0; round < 200; round++)
        try {
          readSound(Buffer.concat([start, randomBytes(round * 3)]));
        } catch (error) {
          expect(error).toBeInstanceOf(SoundProblem);
        }
  });
});
