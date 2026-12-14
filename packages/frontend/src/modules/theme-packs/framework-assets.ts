import { createContext } from 'react';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { FrameworkAsset, ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';

export function frameworkAssetUrl(document: Pick<ThemeFrameworkDocument, 'id' | 'version'>, assetId: string) {
  return `/api/theme-framework/installed/${encodeURIComponent(document.id)}/${encodeURIComponent(document.version)}/assets/${encodeURIComponent(assetId)}`;
}

export const FrameworkAssetSession = createContext<AbortSignal | undefined>(undefined);
type Entry = { data: Blob; timer: ReturnType<typeof setTimeout> };
const pools = new WeakMap<AbortSignal, Map<string, Entry>>();
const assetKey = (document: Pick<ThemeFrameworkDocument, 'id' | 'version'>, asset: FrameworkAsset) =>
  JSON.stringify([document.id, document.version, asset.id, asset.sha256, asset.bytes, asset.mime]);
const maxBytes = 8 * 1024 * 1024;

export function clearFrameworkAssets(session: AbortSignal) {
  const pool = pools.get(session);
  if (pool) for (const entry of pool.values()) clearTimeout(entry.timer);
  pool?.clear();
  pools.delete(session);
}

function clearAbortedSession(this: AbortSignal) {
  clearFrameworkAssets(this);
}

function sessionPool(session: AbortSignal) {
  session.throwIfAborted();
  let pool = pools.get(session);
  if (!pool) {
    pool = new Map();
    pools.set(session, pool);
    session.addEventListener('abort', clearAbortedSession, { once: true });
  }
  return pool;
}

export async function fetchFrameworkAsset(
  document: Pick<ThemeFrameworkDocument, 'id' | 'version'>,
  asset: FrameworkAsset,
  signal: AbortSignal,
  session?: AbortSignal,
) {
  signal.throwIfAborted();
  const pool = session && sessionPool(session);
  const key = assetKey(document, asset);
  const cached = pool?.get(key);
  if (cached) return cached.data;
  const response = await dashboardFetch(frameworkAssetUrl(document, asset.id), {
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.any([...(session ? [session] : []), signal, AbortSignal.timeout(10_000)]),
  });
  if (
    !response.ok ||
    response.headers.get('Content-Type') !== asset.mime ||
    response.headers.get('Content-Length') !== String(asset.bytes) ||
    response.headers.get('ETag') !== `"${asset.sha256}"`
  ) {
    if (session && response.status < 500 && response.status !== 429) clearFrameworkAssets(session);
    throw new Error('The verified theme asset is unavailable.');
  }
  const data = await response.blob();
  signal.throwIfAborted();
  if (data.size !== asset.bytes || data.type !== asset.mime) throw new Error('The verified theme asset is unavailable.');
  if (session && pool && data.size <= maxBytes) {
    if (globalThis.crypto?.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', await data.arrayBuffer());
      if (Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('') !== asset.sha256)
        throw new Error('The verified theme asset is unavailable.');
    }
    signal.throwIfAborted();
    session.throwIfAborted();
    if (pools.get(session) !== pool) throw new Error('The theme has changed.');
    let bytes = data.size;
    const prior = pool.get(key);
    if (prior) return prior.data;
    for (const blob of pool.values()) bytes += blob.data.size;
    for (const [id, blob] of pool) {
      if (bytes <= maxBytes && pool.size < 32) break;
      bytes -= blob.data.size;
      clearTimeout(blob.timer);
      pool.delete(id);
    }
    pool.set(key, { data, timer: setTimeout(() => pool.delete(key), 30000) });
  }
  return data;
}

type SharedImage = {
  references: number;
  controller: AbortController;
  request?: Promise<string>;
  url?: string;
};
const imagesByDocument = new WeakMap<object, Map<string, SharedImage>>();

export function retainFrameworkImage(document: ThemeFrameworkDocument, asset: FrameworkAsset, session?: AbortSignal) {
  const owner = session && !session.aborted ? sessionPool(session) : document;
  const images = imagesByDocument.get(owner) ?? new Map<string, SharedImage>();
  imagesByDocument.set(owner, images);
  const key = assetKey(document, asset);
  const image: SharedImage = images.get(key) ?? { references: 0, controller: new AbortController() };
  images.set(key, image);
  image.references++;
  const { signal } = image.controller;
  return {
    prepare: () => {
      image.request ??= fetchFrameworkAsset(document, asset, signal, session).then((blob) => {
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
