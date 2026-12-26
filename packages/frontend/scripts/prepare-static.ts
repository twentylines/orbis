import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { presetWallpaperSources, presetWidth } from '../src/desktop/wallpaper-presets';
import { limitSheet } from './limit-sheet';
import { buildPreloadScript, collectPreloadAssets, injectPreloadHead, parseRouteManifest } from './preload-assets';

// Only the page itself and public content-hashed bundles get sidecars. Never compress API responses.
const root = 'dist/client';
const named = await Array.fromAsync(new Bun.Glob('assets/manifest-*.js').scan(root));
// A module of our own can have the same name.
const manifests = (await Promise.all(named.map((name) => Bun.file(`${root}/${name}`).text()))).filter((text) =>
  text.startsWith('window.__reactRouterManifest='),
);
if (manifests.length !== 1 || !manifests[0]) throw new Error('Expected one route manifest.');
const manifest = parseRouteManifest(manifests[0]);
const page = await Bun.file(`${root}/index.html`).text();

const styles = [...new Bun.Glob('*.css').scanSync(`${root}/assets`)].filter((name) => !name.startsWith('limits.'));
const texts = await Promise.all(styles.map((name) => Bun.file(`${root}/assets/${name}`).text()));
// The sheet of phones only wins over the one of pages while both are in one file, in this order.
const [ofPages, ...more] = styles.filter((_, at) => texts[at]?.includes('--desktop-route-header-gap:'));
if (!ofPages || more.length) throw new Error('The styles of pages were split into several files.');
const { shell, apps } = collectPreloadAssets(manifest, page);
await Bun.write(`${root}/index.html`, injectPreloadHead(page, buildPreloadScript([`/assets/${ofPages}`, ...shell], apps)));
await Promise.all(styles.map((name, at) => Bun.write(`${root}/assets/limits.${name}`, limitSheet(texts[at] ?? ''))));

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
