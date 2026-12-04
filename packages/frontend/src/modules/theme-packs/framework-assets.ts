import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { FrameworkAsset, ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';

export function frameworkAssetUrl(document: Pick<ThemeFrameworkDocument, 'id' | 'version'>, assetId: string) {
  return `/api/theme-framework/installed/${encodeURIComponent(document.id)}/${encodeURIComponent(document.version)}/assets/${encodeURIComponent(assetId)}`;
}

export async function fetchFrameworkAsset(document: Pick<ThemeFrameworkDocument, 'id' | 'version'>, asset: FrameworkAsset, signal: AbortSignal) {
  const response = await dashboardFetch(frameworkAssetUrl(document, asset.id), {
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (
    !response.ok ||
    response.headers.get('Content-Type') !== asset.mime ||
    response.headers.get('Content-Length') !== String(asset.bytes) ||
    response.headers.get('ETag') !== `"${asset.sha256}"`
  ) {
    throw new Error('The verified theme asset is unavailable.');
  }
  const data = await response.blob();
  signal.throwIfAborted();
  if (data.size !== asset.bytes || data.type !== asset.mime) throw new Error('The verified theme asset is unavailable.');
  return data;
}

type SharedImage = {
  references: number;
  controller: AbortController;
  request?: Promise<string>;
  url?: string;
};
const imagesByDocument = new WeakMap<ThemeFrameworkDocument, Map<string, SharedImage>>();

export function retainFrameworkImage(document: ThemeFrameworkDocument, asset: FrameworkAsset) {
  const images = imagesByDocument.get(document) ?? new Map<string, SharedImage>();
  imagesByDocument.set(document, images);
  const key = `${asset.id}:${asset.sha256}`;
  const image: SharedImage = images.get(key) ?? { references: 0, controller: new AbortController() };
  images.set(key, image);
  image.references++;
  const { signal } = image.controller;
  return {
    prepare: () => {
      image.request ??= fetchFrameworkAsset(document, asset, signal).then((blob) => {
        signal.throwIfAborted();
        image.url = URL.createObjectURL(blob);
        return image.url;
      });
      return image.request;
    },
    release: () => {
      image.references--;
      queueMicrotask(() => {
        if (image.references || images.get(key) !== image) return;
        images.delete(key);
        image.controller.abort();
        if (image.url) URL.revokeObjectURL(image.url);
      });
    },
  };
}
