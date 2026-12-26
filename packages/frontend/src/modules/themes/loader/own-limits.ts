import type { OwnLimits } from '@runtipi/common/schemas/theme/registry';

/** scripts/limit-sheet.ts writes one of these beside every stylesheet of the build. */
export const limitAddress = (address: string) => address.replace(/\/assets\/([\w.-]+\.css)$/, '/assets/limits.$1');
export const limitMark = 'data-orbis-limits';
const patience = 2000;

/** Phones and touch screens keep controls a finger can hit. */
const pointed = '(pointer: fine) and (min-width: 761px)';

export function limitValues({ control, shadow, letters, ...sizes }: OwnLimits, still = false): string {
  const own = Object.entries(sizes).map(([name, value]) => `--limit-${name}:${value}px`);
  if (shadow === false) own.push('--limit-shadow:none');
  if (still) own.push('--limit-time:.01ms');
  if (letters === false) {
    own.push('--limit-letters:normal', '--limit-bold:700', '--limit-plain:400');
    if (sizes.text !== undefined) own.push(`--limit-least:${sizes.text}px`);
  }
  return `:root{${own.join(';')}}${control === undefined ? '' : `@media ${pointed}{:root{--limit-control:${control}px}}`}`;
}

/** Loads the limits of every stylesheet in the document, also of those that come with a page later. Until `apply` they wait without effect, because the page before is still on the screen. */
export function followLimits(document: Document): { ready: Promise<unknown>; apply: () => void; stop: () => void } {
  let applies = false;
  const build = (globalThis as { __reactRouterManifest?: { version?: string } }).__reactRouterManifest?.version ?? '';
  const own = new Map<string, { link: HTMLLinkElement; loaded: Promise<unknown> }>();
  const follow = () => {
    const wanted = new Set<string>();
    let last: Element | null = null;
    for (const sheet of document.head.querySelectorAll<HTMLLinkElement>(`link[rel="stylesheet"]:not([${limitMark}])`)) {
      const address = sheet.getAttribute('href') ?? '';
      const limits = limitAddress(address);
      if (limits === address || wanted.has(address)) continue;
      wanted.add(address);
      let entry = own.get(address);
      if (!entry) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = `${limits}?${build}`;
        link.setAttribute(limitMark, '');
        if (!applies) link.media = 'not all';
        const loaded = new Promise((resolve) => {
          link.onload = resolve;
          link.onerror = resolve;
          setTimeout(resolve, patience);
        });
        entry = { link, loaded };
        own.set(address, entry);
      }
      // They keep the order of the sheets they belong to.
      const after: Element | null = last;
      if (!entry.link.isConnected || (after && entry.link.previousElementSibling !== after)) {
        if (after) after.after(entry.link);
        else document.head.append(entry.link);
      }
      last = entry.link;
    }
    for (const [address, { link }] of own)
      if (!wanted.has(address)) {
        link.remove();
        own.delete(address);
      }
  };
  follow();
  const watch = new MutationObserver((changes) => {
    const foreign = changes.some(({ addedNodes, removedNodes }) =>
      [...addedNodes, ...removedNodes].some((node) => node.nodeName === 'LINK' && !(node as Element).hasAttribute(limitMark)),
    );
    if (foreign) follow();
  });
  watch.observe(document.head, { childList: true });
  return {
    ready: Promise.all([...own.values()].map(({ loaded }) => loaded)),
    apply: () => {
      applies = true;
      for (const { link } of own.values()) link.removeAttribute('media');
    },
    stop: () => {
      watch.disconnect();
      for (const { link } of own.values()) link.remove();
      own.clear();
    },
  };
}
