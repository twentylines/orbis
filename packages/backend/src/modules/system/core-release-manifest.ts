export const CORE_RELEASE_MANIFEST = 'release-manifest.json';
export const RELEASE_PACKAGE = 'orbis.orbis';

export function coreReleaseManifestUrl(tag: string) {
  return `https://github.com/twentylines/orbis/releases/download/${tag}/${CORE_RELEASE_MANIFEST}`;
}
