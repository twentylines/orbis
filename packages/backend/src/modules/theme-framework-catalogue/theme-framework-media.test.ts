import type { FrameworkAsset } from '@runtipi/common/schemas/theme-framework-contract';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { verifyFrameworkMedia } from './theme-framework-media';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

function convert(args: string[]) {
  return execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...args, 'pipe:1'], {
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function wav(durationMs: number) {
  const samples = Buffer.alloc(durationMs * 96);
  const header = Buffer.from('524946460000000057415645666d7420100000000100010080bb000000770100020010006461746100000000', 'hex');
  header.writeUInt32LE(samples.length + 36, 4);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

function describeAsset(extension: string, data: Buffer) {
  return { id: 'sample', path: `assets/sample.${extension}`, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
}

function check(asset: FrameworkAsset, data: Buffer) {
  return verifyFrameworkMedia(asset, data, AbortSignal.timeout(10_000));
}

it.each([
  ['png', 'image/png', 'png'],
  ['jpg', 'image/jpeg', 'mjpeg'],
  ['webp', 'image/webp', 'libwebp'],
] as const)('decodes a %s image to its declared dimensions', async (extension, mime, codec) => {
  const data = convert(['-f', 'lavfi', '-i', 'color=c=red:s=2x2', '-frames:v', '1', '-threads', '1', '-c:v', codec, '-f', 'image2pipe']);
  const asset = { ...describeAsset(extension, data), kind: 'image', mime, width: 2, height: 2 } as const;
  await expect(check(asset, data)).resolves.toBeUndefined();
  await expect(check({ ...asset, width: 3 }, data)).rejects.toThrow('could not be decoded');
});

it.each([
  ['wav', 'audio/wav', 'pcm_s16le', 'wav'],
  ['ogg', 'audio/ogg', 'libopus', 'ogg'],
  ['mp3', 'audio/mpeg', 'libmp3lame', 'mp3'],
] as const)('checks the actual sample count of a %s sound', async (extension, mime, codec, muxer) => {
  const data =
    extension === 'wav' ? wav(250) : convert(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.25', '-c:a', codec, '-f', muxer]);
  const asset = { ...describeAsset(extension, data), kind: 'audio', mime, durationMs: 250 } as const;
  await expect(check(asset, data)).resolves.toBeUndefined();
  await expect(check({ ...asset, durationMs: 500 }, data)).rejects.toThrow('could not be decoded');
});

it('stops decoding when audio exceeds the 30 second output limit', async () => {
  const data = wav(30_050);
  await expect(check({ ...describeAsset('wav', data), kind: 'audio', mime: 'audio/wav', durationMs: 30_000 }, data)).rejects.toThrow(
    'could not be decoded',
  );
});

it('decodes a bundled WOFF2 font and rejects incomplete compressed data', async () => {
  const data = await readFile(new URL('../../../../frontend/public/fonts/source-sans-3-variable.woff2', import.meta.url));
  const font = { ...describeAsset('woff2', data), kind: 'font', mime: 'font/woff2' } as const;
  await expect(check(font, data)).resolves.toBeUndefined();
  const incomplete = Buffer.from(data.subarray(0, data.length - 100));
  incomplete.writeUInt32BE(incomplete.length, 8);
  await expect(check({ ...font, ...describeAsset('woff2', incomplete) }, incomplete)).rejects.toThrow('could not be decoded');
});
