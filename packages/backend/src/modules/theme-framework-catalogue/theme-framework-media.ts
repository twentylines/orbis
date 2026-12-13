import type { FrameworkAsset } from '@runtipi/common/schemas/theme-framework-contract';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_PIXELS = 33_554_432;
const MAX_FONT_BYTES = 32 * 1024 * 1024;
const MAX_SOUND_MS = 30_000;
const PCM_BYTES_PER_MS = 96; // 48 kHz, mono, signed 16-bit samples.
const DECODER_TIMEOUT_MS = 8_000;
const DECODER_USER = process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : undefined;
const invalid = () => new Error('The theme media could not be decoded.');

export class ThemeDecoderUnavailable extends Error {}

function decode(
  program: 'ffmpeg' | 'woff2_decompress',
  args: string[],
  input: Buffer | undefined,
  maxOutput: number,
  signal: AbortSignal,
  cwd?: string,
): Promise<number> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(DECODER_TIMEOUT_MS)]);
  deadline.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: cwd ?? '/',
      env: { PATH: process.env.PATH, LC_ALL: 'C' },
      stdio: ['pipe', 'pipe', 'ignore'],
      ...DECODER_USER,
      signal: deadline,
      killSignal: 'SIGKILL',
    });
    let failure: unknown;
    let bytes = 0;
    child.once('error', (error: NodeJS.ErrnoException) => {
      failure = ['ENOENT', 'EACCES', 'EPERM'].includes(error.code ?? '') ? new ThemeDecoderUnavailable() : invalid();
    });
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxOutput) {
        failure = invalid();
        child.kill('SIGKILL');
      }
    });
    child.stdin.on('error', () => {
      // A rejected stream can close its input before the entire buffer is written.
      // The exit status and output validation determine the result.
    });
    child.once('close', (code) => {
      if (failure) reject(failure);
      else if (code !== 0 || deadline.aborted) reject(invalid());
      else resolve(bytes);
    });
    child.stdin.end(input);
  });
}

function ffmpegInput(demuxer: string) {
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-xerror',
    '-abort_on',
    'empty_output',
    '-threads',
    '1',
    '-filter_threads',
    '1',
    '-max_alloc',
    String(192 * 1024 * 1024),
    '-max_pixels',
    String(MAX_PIXELS),
    '-max_streams',
    '1',
    '-err_detect',
    'explode',
    '-protocol_whitelist',
    'pipe',
    '-f',
    demuxer,
    '-i',
    'pipe:0',
  ];
}

async function verifyFont(data: Buffer, signal: AbortSignal) {
  const size = data.readUInt32BE(16);
  if (size < 12 || size > MAX_FONT_BYTES) throw invalid();
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-theme-font-'));
  try {
    const input = path.join(folder, 'asset.woff2');
    await fs.writeFile(input, data, { mode: 0o600, flag: 'wx' });
    if (DECODER_USER) {
      await fs.chown(input, DECODER_USER.uid, DECODER_USER.gid);
      await fs.chown(folder, DECODER_USER.uid, DECODER_USER.gid);
    }
    await decode('woff2_decompress', ['asset.woff2'], undefined, 4_096, signal, folder);
    const output = await fs.open(path.join(folder, 'asset.ttf'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const info = await output.stat();
      const expectedOwner = DECODER_USER?.uid ?? process.getuid?.();
      if (
        !info.isFile() ||
        (expectedOwner !== undefined && info.uid !== expectedOwner) ||
        info.nlink !== 1 ||
        info.size < 12 ||
        info.size > MAX_FONT_BYTES
      ) {
        throw invalid();
      }
      const prefix = Buffer.alloc(4);
      if ((await output.read(prefix, 0, prefix.length, 0)).bytesRead !== 4) throw invalid();
      if (prefix.readUInt32BE(0) !== 0x00010000 && !['OTTO', 'ttcf', 'true'].includes(prefix.toString('ascii'))) throw invalid();
    } finally {
      await output.close();
    }
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

export async function verifyFrameworkMedia(asset: FrameworkAsset, data: Buffer, signal: AbortSignal) {
  if (asset.kind === 'font') return verifyFont(data, signal);
  if (asset.kind === 'audio') {
    const demuxer = { 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3' }[asset.mime];
    const output = await decode(
      'ffmpeg',
      [...ffmpegInput(demuxer), '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'],
      data,
      MAX_SOUND_MS * PCM_BYTES_PER_MS,
      signal,
    );
    if (output <= 0 || output % 2 !== 0 || Math.abs(output / PCM_BYTES_PER_MS - asset.durationMs) > 100) throw invalid();
    return;
  }

  const demuxer = { 'image/png': 'png_pipe', 'image/jpeg': 'jpeg_pipe', 'image/webp': 'webp_pipe' }[asset.mime];
  const output = await decode(
    'ffmpeg',
    [
      ...ffmpegInput(demuxer),
      '-map',
      '0:v:0',
      '-an',
      '-sn',
      '-dn',
      '-fps_mode',
      'passthrough',
      '-threads',
      '1',
      '-pix_fmt',
      'rgba',
      '-c:v',
      'rawvideo',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    data,
    asset.width * asset.height * 4,
    signal,
  );
  if (output !== asset.width * asset.height * 4) throw invalid();
}
