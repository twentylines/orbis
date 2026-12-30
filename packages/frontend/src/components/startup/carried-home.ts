export const carriedHomeKey = 'orbis-carried-home';
const mark = 'data-orbis-carried-home';
/** Browsers keep about five million characters for a tab. */
const limit = 4_000_000;
const names = { key: carriedHomeKey, mark, limit };

type Carried = { at: number; styles: string[]; html: string };

const readAsUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/** An address made by this page ends with it, so the picture itself goes along. */
async function lasting(address: string) {
  const blob = await (await fetch(address)).blob();
  if (blob.size < 200_000) return readAsUrl(blob);
  const picture = await createImageBitmap(blob);
  const scale = Math.min(1, 2560 / picture.width);
  const canvas = Object.assign(document.createElement('canvas'), {
    width: Math.round(picture.width * scale),
    height: Math.round(picture.height * scale),
  });
  canvas.getContext('2d')?.drawImage(picture, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.86);
}

/** Keeps the Home that is on the screen, so that the next page starts with it instead of an empty one. */
export async function carryHome(shown: Element) {
  try {
    const copy = shown.cloneNode(true) as HTMLElement;
    const canvases = shown.querySelectorAll('canvas');
    for (const [index, canvas] of copy.querySelectorAll('canvas').entries())
      canvas.style.background = `url(${canvases[index]?.toDataURL()}) 0 0 / 100% 100% no-repeat`;
    for (const node of copy.querySelectorAll('script, style, link, iframe, object, embed')) node.remove();
    let html = copy.outerHTML;
    const made = new Set(html.match(/blob:[^"'&)\s]+/g));
    await Promise.all(
      [...made].map(async (address) => {
        const url = await lasting(address);
        html = html.replaceAll(address, url);
      }),
    );
    const styles = new Set<string>();
    for (const { href, ownerNode } of document.styleSheets)
      if (href?.startsWith(`${window.location.origin}/assets/`) && !(ownerNode as Element | null)?.closest('[data-orbis-theme]'))
        styles.add(new URL(href).pathname);
    const kept = JSON.stringify({ at: Date.now(), styles: [...styles], html } satisfies Carried);
    if (kept.length <= limit) sessionStorage.setItem(carriedHomeKey, kept);
  } catch {
    // The next page starts with its own screen then.
  }
}

/** Runs as text in the head of the page, so it can only use what it is given. */
function showCarriedHome(given: typeof names) {
  try {
    const raw = sessionStorage.getItem(given.key);
    sessionStorage.removeItem(given.key);
    if (!raw || raw.length > given.limit) return;
    const { at, styles, html } = JSON.parse(raw) as Carried;
    const root = document.documentElement;
    if (!(Date.now() - at < 15_000) || root.dataset.orbisTheme) return;
    const template = document.createElement('template');
    template.innerHTML = html;
    for (const element of template.content.querySelectorAll('*')) {
      if (/^(script|style|link|iframe|object|embed|meta|base)$/i.test(element.tagName)) return;
      for (const { name, value } of element.attributes) if (/^on|^srcdoc$/i.test(name) || /^\s*javascript:/i.test(value)) return;
    }
    const host = document.createElement('div');
    host.setAttribute(given.mark, '');
    host.setAttribute('aria-hidden', 'true');
    host.inert = true;
    Object.assign(host.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483646',
      overflow: 'hidden',
      contain: 'layout paint',
    });
    for (const href of styles) {
      if (!/^\/assets\/[\w.-]+\.css$/.test(href)) return;
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href });
      // Nothing is drawn before these styles are there, so the last page stays on the screen until then.
      link.setAttribute('blocking', 'render');
      host.append(link);
    }
    for (const image of template.content.querySelectorAll('img')) {
      image.loading = 'eager';
      image.decoding = 'sync';
    }
    host.append(template.content);
    root.append(host);
    root.setAttribute(given.mark, '');
    setTimeout(() => {
      host.remove();
      root.removeAttribute(given.mark);
    }, 12_000);
  } catch {
    // Orbis starts with its own screen then.
  }
}
export const carriedHomeBootstrap = `(${showCarriedHome.toString()})(${JSON.stringify(names)})`;

const host = () => (typeof document === 'undefined' ? null : document.querySelector<HTMLElement>(`div[${mark}]:not([data-going])`));
export const homeIsCarried = () => host() !== null;
/** The page itself has something to show now. */
export function dropCarriedHome() {
  const home = host();
  if (!home) return;
  home.dataset.going = '';
  const end = () => {
    home.remove();
    document.documentElement.removeAttribute(mark);
  };
  const fade = home.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: 360, easing: 'ease-in-out', fill: 'both' });
  if (fade) fade.finished.then(end, end);
  else end();
}
