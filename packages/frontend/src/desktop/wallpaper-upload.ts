import { imageDimensionsFromData } from 'image-dimensions';
import { isSha256 } from '@/lib/identifiers';
import { sendUpload, type UploadError } from '@/lib/dashboard-upload';
import { wallpaperFileLimit } from './wallpaper-cache';

export function wallpaperRequestError(status: number, value?: unknown) {
  if (status === 401) return 'Session expired. Sign in again.';
  if (status === 413) return 'Choose an image up to 32 MB.';
  if (status === 404) return 'Wallpaper uploads are unavailable on this server. Update Orbis and try again.';
  return status < 500 && value && typeof value === 'object' && 'message' in value && typeof value.message === 'string' && value.message.length <= 500
    ? value.message
    : 'The wallpaper could not be saved. Check the connection and try again.';
}

export async function checkWallpaper(file: File, signal: AbortSignal) {
  if (!file.size || file.size > wallpaperFileLimit) throw new Error('Choose an image up to 32 MB.');
  const dimensions = imageDimensionsFromData(new Uint8Array(await file.arrayBuffer()));
  if (!dimensions || !['png', 'jpeg', 'webp'].includes(dimensions.type)) throw new Error('Choose a readable PNG, JPEG or WebP image.');
  if (
    ![dimensions.width, dimensions.height].every((side) => Number.isInteger(side) && side > 0 && side <= 16384) ||
    dimensions.width * dimensions.height > 64_000_000
  ) {
    throw new Error('Use an image up to 64 megapixels, with neither side larger than 16,384 pixels.');
  }
  signal.throwIfAborted();
  const source = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = source;
    await new Promise<void>((resolve, reject) => {
      const aborted = () => reject(signal.reason);
      signal.addEventListener('abort', aborted, { once: true });
      image
        .decode()
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', aborted));
    });
    signal.throwIfAborted();
    if (
      !image.naturalWidth ||
      !image.naturalHeight ||
      image.naturalWidth > 16384 ||
      image.naturalHeight > 16384 ||
      image.naturalWidth * image.naturalHeight > 64_000_000
    )
      throw new Error('Use an image up to 64 megapixels, with neither side larger than 16,384 pixels.');
    return `image/${dimensions.type}`;
  } finally {
    image.src = '';
    URL.revokeObjectURL(source);
  }
}

const uploadFailures = {
  aborted: 'Upload canceled. Try again.',
  timeout: 'Upload timed out. Check the connection and try again.',
  network: 'The wallpaper could not be saved. Check the connection and try again.',
};

export async function sendWallpaper(file: File, signal: AbortSignal, progress: (percent: number | null) => void): Promise<string> {
  signal.throwIfAborted();
  const body = new FormData();
  body.append('image', file, file.name);
  const { status, text } = await sendUpload({
    method: 'POST',
    url: '/api/desktop-preferences/wallpaper',
    body,
    signal,
    timeout: 120_000,
    onProgress: (event) => progress(event.lengthComputable ? Math.min(100, Math.round((event.loaded / event.total) * 100)) : null),
  }).catch((error: UploadError) => {
    throw new Error(uploadFailures[error.reason]);
  });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  if (status < 200 || status >= 300) throw new Error(wallpaperRequestError(status, value));
  if (!value || typeof value !== 'object' || !('hash' in value) || !isSha256(value.hash))
    throw new Error('The server returned an invalid wallpaper.');
  return value.hash;
}
