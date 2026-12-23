import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { presetWallpaperSources, presetWidth } from '../src/desktop/wallpaper-presets';

// Only the page itself and public content-hashed bundles get sidecars. Never compress API responses.
const root = 'dist/client';
const paths = ['index.html', ...new Bun.Glob('{assets,recovery}/*.{js,css}').scanSync(root)];
if (paths.length < 2) throw new Error('No bundles to compress.');
for (const path of paths) {
  const file = Bun.file(`${root}/${path}`);
  if (file.size < 1024 || !/^index\.html$|-[\w-]{8}\.(js|css)$/.test(path)) continue;
  const bytes = await file.bytes();
  await Bun.write(`${root}/${path}.br`, brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }));
  await Bun.write(`${root}/${path}.gz`, gzipSync(bytes));
}

// The pinned runtime supports Image, while the workspace still ships the earlier Bun declarations.
const { Image } = Bun as typeof Bun & {
  Image: new (
    input: Blob,
  ) => { metadata(): Promise<{ width: number }>; resize(width: number): { webp(options: { quality: number }): { bytes(): Promise<Uint8Array> } } };
};
for (const source of Object.values(presetWallpaperSources)) {
  const original = Bun.file(root + source);
  const image = new Image(original);
  if ((await image.metadata()).width !== presetWidth(source)) throw new Error(`Wrong srcset width for ${source}`);
  const bytes = await image.resize(1920).webp({ quality: 86 }).bytes();
  await Bun.write(root + source.replace('.webp', '-1920.webp'), bytes);
}
