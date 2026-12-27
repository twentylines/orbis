import { createLazy } from '@/lib/lazy-component';

const load = () => import('./paired-library');
const tile = createLazy(load, (module) => module.PairedAppTile);
const docker = createLazy(load, (module) => module.PairedDockerApps);
export const PairedAppTile = tile.Component;
export const PairedDockerApps = docker.Component;

/** Only somebody with paired servers ever sees these. They are fetched as soon as there are any. */
export const preloadPairedLibrary = () => {
  void tile.preload();
  void docker.preload();
};
