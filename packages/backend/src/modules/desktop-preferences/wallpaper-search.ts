import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { isRecord, sha256Hex } from '@/common/values';
import type { WallpaperPhoto } from '@runtipi/common/schemas/look-change';
import { imageDimensionsFromData } from 'image-dimensions';
import { Worker } from 'node:worker_threads';
import type { WallpaperColours } from '@runtipi/common/schemas/wallpaper-palette';
import { ToolError } from '../agent-access/agent-input';
import { isPublicAddress } from '../widgets/public-address';
import { WALLPAPER_LIMIT } from './desktop-wallpaper-limits';

const commons = 'commons.wikimedia.org';
const images = 'upload.wikimedia.org';
const lifetime = 60 * 60_000;
const tooLarge = 'This picture is too large. Choose another one.';
const wrongType = 'This is not a readable JPEG picture. Choose another one.';
const unavailable = 'Orbis could not reach Wikimedia Commons. Check the internet connection and try again.';
const wrongPlace = 'The picture leads outside Wikimedia Commons or to a private address.';
const expired = 'This picture is no longer available. Search for it again.';

function address(url: URL, host: string) {
  if (
    url.protocol !== 'https:' ||
    (url.origin !== `https://${host}` && !(host === images && url.origin === 'https://thumb.wikimedia.org')) ||
    url.username ||
    url.password ||
    url.hash ||
    (host === images && !url.pathname.startsWith('/wikipedia/commons/'))
  )
    throw new ToolError(wrongPlace);
  return url;
}

export async function readCommons(start: URL, picture = false, timeout = 15000) {
  let url = start;
  const signal = AbortSignal.timeout(timeout);
  const host = picture ? images : commons;
  const limit = picture ? WALLPAPER_LIMIT : 1024 * 1024;
  const big = picture ? tooLarge : 'The search returned too much data. Try more specific words.';
  try {
    for (let step = 0; step < 4; step++) {
      const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        const request = https.get(
          address(url, host),
          {
            agent: false,
            signal,
            headers: { 'User-Agent': 'OrbisWallpaper/1.0', 'Accept-Encoding': 'identity' },
            lookup: (name, options, callback) => {
              lookup(name, { all: true }).then(
                (targets) => {
                  const target = targets[0];
                  if (!target || targets.some(({ address }) => !isPublicAddress(address))) return callback(new ToolError(wrongPlace), '', 4);
                  if (options.all) callback(null, targets);
                  else callback(null, target.address, target.family);
                },
                (error) => callback(error, '', 4),
              );
            },
          },
          resolve,
        );
        request.on('error', reject);
      });
      try {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          url = address(new URL(response.headers.location, url), host);
          continue;
        }
        if (status === 429) throw new ToolError('Wikimedia Commons is busy. Try again later.');
        if (status !== 200) throw new ToolError(`Wikimedia Commons could not send ${picture ? 'the picture' : 'the results'} (HTTP ${status}).`);
        if (Number(response.headers['content-length']) > limit) throw new ToolError(big);
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > limit) throw new ToolError(big);
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      } finally {
        response.destroy();
      }
    }
    throw new ToolError('Wikimedia Commons redirected the request too many times.');
  } catch (error) {
    if (error instanceof ToolError) throw error;
    if (signal.aborted) throw new ToolError('Wikimedia Commons took too long to answer. Try again.');
    if (isRecord(error) && /CERT|TLS|SSL/.test(String(error.code)))
      throw new ToolError('Orbis could not verify the secure connection to Wikimedia Commons.');
    throw new ToolError(unavailable);
  }
}

type Decoded = { picture: Buffer; colours: WallpaperColours };
async function cleanPicture(bytes: Buffer): Promise<Decoded> {
  let size: ReturnType<typeof imageDimensionsFromData>;
  try {
    size = imageDimensionsFromData(bytes);
  } catch {
    throw new ToolError(wrongType);
  }
  if (size?.type !== 'jpeg') throw new ToolError(wrongType);
  if (size.width > 2560 || size.height > 2560 || size.width * size.height > 5000000) throw new ToolError(tooLarge);
  const worker = new Worker(new URL('./wallpaper-jpeg.mjs', import.meta.url), { workerData: bytes, resourceLimits: { maxOldGenerationSizeMb: 160 } });
  const signal = AbortSignal.timeout(10000);
  try {
    return await new Promise<Decoded>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new ToolError('This picture took too long to read. Choose another one.')), { once: true });
      worker.once('error', () => reject(new ToolError(wrongType)));
      worker.once('exit', () => reject(new ToolError(wrongType)));
      worker.once('message', (result: Decoded | null) => {
        if (!result) return reject(new ToolError('Choose a landscape picture at least 1920 pixels wide.'));
        if (result.picture.length > WALLPAPER_LIMIT) return reject(new ToolError(tooLarge));
        resolve({ ...result, picture: Buffer.from(result.picture) });
      });
    });
  } finally {
    await worker.terminate();
  }
}

const plain = (value: unknown) =>
  typeof value === 'string'
    ? value
        .slice(0, 2048)
        .replace(/<[^>]*>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240)
        .trimEnd()
    : '';
type Result = Omit<WallpaperPhoto, 'image'> & { width: number; height: number };
type Entry = {
  user: number;
  result: Result;
  url: URL;
  ready?: Promise<Decoded>;
  onlySample?: boolean;
  data?: Buffer;
  hash?: string;
  timer: NodeJS.Timeout;
};
let downloading = 0;
const entries = new Map<string, Entry>();

export function releasePicture(user: number, id?: string) {
  const entry = id && entries.get(id);
  if (!entry || entry.user !== user) return;
  clearTimeout(entry.timer);
  entries.delete(entry.result.id);
}

export function previewPicture(user: number, hash: string) {
  for (const entry of entries.values()) if (entry.user === user && entry.hash === hash) return entry.data;
}

function details(page: unknown) {
  if (!isRecord(page) || !Number.isSafeInteger(page.pageid) || !Array.isArray(page.imageinfo)) return;
  const info = page.imageinfo[0];
  if (!isRecord(info) || info.mime !== 'image/jpeg' || !isRecord(info.extmetadata)) return;
  const { width, height, thumburl } = info;
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    width < 1920 ||
    height >= width ||
    typeof thumburl !== 'string' ||
    thumburl.length > 2048
  )
    return;
  const { Artist, LicenseShortName } = info.extmetadata;
  const author = isRecord(Artist) && plain(Artist.value);
  const licence = isRecord(LicenseShortName) && plain(LicenseShortName.value);
  const title = plain(page.title)
    .replace(/^File:/, '')
    .replace(/\.jpe?g$/i, '');
  if (!author || !title || !licence || !/^(?:CC (?:BY(?:-SA)? [1-4]\.0|0)|CC0|Public domain)$/i.test(licence)) return;
  const url = URL.parse(thumburl);
  if (!url) return;
  try {
    address(url, images);
  } catch {
    return;
  }
  url.search = '';
  const source = `https://${commons}/wiki/Special:Redirect/page/${page.pageid}`;
  return { url, result: { id: `web-${randomUUID()}`, title, author, licence, source, width, height } };
}

export async function searchWallpapers(user: number, words: string) {
  if (!/^[\p{L}\p{M}\p{N} -]{1,100}$/u.test(words.trim())) throw new ToolError('Use only public search words, without links or addresses.');
  const url = new URL(`https://${commons}/w/api.php`);
  url.search = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    generator: 'search',
    gsrsearch: `${words.trim()} filetype:bitmap`,
    gsrnamespace: '6',
    gsrlimit: '30',
    prop: 'imageinfo',
    iiprop: 'url|mime|size|extmetadata',
    iiextmetadatafilter: 'Artist|LicenseShortName',
    iiurlwidth: '1920',
  }).toString();
  const bytes = await readCommons(url);
  let body: unknown;
  try {
    body = JSON.parse(bytes.toString());
  } catch {
    throw new ToolError('Wikimedia Commons sent unreadable results. Try again.');
  }
  if (isRecord(body) && isRecord(body.error) && String(body.error.code).includes('busy'))
    throw new ToolError('Wikimedia Commons is busy. Try again later.');
  if (!isRecord(body) || body.error) throw new ToolError('Wikimedia Commons could not run this search. Try again later.');
  const pages = isRecord(body.query) && Array.isArray(body.query.pages) ? body.query.pages : [];
  const results: Result[] = [];
  for (const page of pages.filter(isRecord).sort((a, b) => Number(a.index) - Number(b.index))) {
    const found = details(page);
    if (!found) continue;
    const { id } = found.result;
    if (entries.size >= 512) {
      const old = [...entries.values()].find((entry) => !entry.ready);
      if (!old) throw new ToolError('Too many pictures are waiting for review. Finish a review first.');
      releasePicture(old.user, old.result.id);
    }
    entries.set(id, { ...found, user, timer: setTimeout(() => releasePicture(user, id), lifetime).unref() });
    results.push(found.result);
    if (results.length === 8) break;
  }
  if (!results.length) throw new ToolError('No licensed landscape photos at least 1920 pixels wide were found. Try other words.');
  return results;
}

export async function preparePicture(user: number, id: string, sample = false): Promise<WallpaperPhoto & { colours: WallpaperColours }> {
  const entry = entries.get(id);
  if (!entry || entry.user !== user) throw new ToolError(expired);
  if (!entry.ready) {
    const kept = [...entries.values()].filter((one) => one.ready);
    if (kept.length >= 12) {
      const seen = kept.find((one) => one.onlySample && one.data);
      if (!seen) throw new ToolError('Too many pictures are waiting for review. Finish a review first.');
      Object.assign(seen, { ready: undefined, data: undefined, hash: undefined, onlySample: undefined });
    }
    if (downloading >= 2) throw new ToolError('Orbis is already reading two pictures. Try again shortly.');
    downloading++;
    entry.ready = readCommons(entry.url, true)
      .then(cleanPicture)
      .finally(() => {
        downloading--;
      });
  }
  entry.onlySample = sample && entry.onlySample !== false;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => releasePicture(user, id), lifetime).unref();
  try {
    const { picture, colours } = await entry.ready;
    entry.data = picture;
    entry.hash ??= sha256Hex(entry.data);
    return { ...entry.result, image: entry.hash, colours };
  } catch (error) {
    releasePicture(user, id);
    throw error;
  }
}
