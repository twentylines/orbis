import { useEffect, useMemo, useState } from 'react';
import { dashboardFetch } from './dashboard-session-transport';

const kept = new Map<string, string>();
const reading = new Map<string, Promise<string | undefined>>();

async function read(address: string) {
  const response = await dashboardFetch(address, { credentials: 'same-origin', signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error('This file could not be loaded.');
  return URL.createObjectURL(await response.blob());
}

/** What an <img> can show of a file that was read, or nothing until it was. */
export const keptFile = (address: string) => kept.get(address);

/** Shows a file this page made itself, before the server is asked for it. */
export const keepAs = (address: string, made: string) => void kept.set(address, made);

/**
 * Reads a file that needs a sign-in and gives it an address for as long as the page is open. Copies of a page show their
 * pictures long after the original is gone, so an address must never be taken back.
 */
export function keepFile(address: string) {
  const known = kept.get(address);
  if (known) return Promise.resolve(known);
  let work = reading.get(address);
  if (!work) {
    work = read(address)
      .catch(() => read(address))
      .then(
        (made) => {
          kept.set(address, made);
          return made;
        },
        () => undefined,
      )
      .finally(() => reading.delete(address));
    reading.set(address, work);
  }
  return work;
}

export function useKeptFile(address: string) {
  const [, setArrived] = useState('');
  const known = kept.get(address);
  useEffect(() => {
    if (known) return;
    let current = true;
    void keepFile(address).then((made) => {
      if (current && made) setArrived(address);
    });
    return () => {
      current = false;
    };
  }, [address, known]);
  return known;
}

/** Fills in the pictures of a copied page that need a sign-in. */
export function showKeptPictures(copy: ParentNode) {
  for (const image of copy.querySelectorAll<HTMLImageElement>('img[data-kept]')) {
    const address = image.dataset.kept ?? '';
    const known = kept.get(address);
    if (known) {
      if (image.getAttribute('src') !== known) image.src = known;
    } else
      void keepFile(address).then((made) => {
        if (made && image.dataset.kept === address) image.src = made;
      });
  }
}

/**
 * Addresses for pictures and fonts of a widget or a theme. The dashboard signs in with a header, which an <img> or a font
 * cannot send, so the files are read here and shown from memory. `base` has to name one exact state of the files.
 */
export function useFileAddresses(base: string, paths: readonly string[]) {
  const [settled, setSettled] = useState('');
  const wanted = useMemo(() => new Map(paths.map((path) => [path, base + path.split('/').map(encodeURIComponent).join('/')])), [base, paths]);
  const ready = settled === base || [...wanted.values()].every((address) => kept.has(address));
  useEffect(() => {
    if (ready) return;
    let current = true;
    void Promise.all([...wanted.values()].map(keepFile)).then(() => {
      if (current) setSettled(base);
    });
    return () => {
      current = false;
    };
  }, [base, wanted, ready]);
  return useMemo(() => (path: string) => (ready ? kept.get(wanted.get(path) ?? '') : undefined), [wanted, ready]);
}
