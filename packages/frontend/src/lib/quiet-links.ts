import { linkDrop } from './link-drop';

const hidden = 'data-orbis-href';

const show = (link: Element) => {
  const href = link.getAttribute(hidden);
  if (href === null) return;
  if (!link.hasAttribute('href')) link.setAttribute('href', href);
  for (const name of [hidden, ...(link.getAttribute('data-orbis-added') ?? '').split(' ').filter(Boolean), 'data-orbis-added'])
    link.removeAttribute(name);
};

const hide = (link: HTMLAnchorElement) => {
  if (link === document.activeElement && link.matches(':focus-visible')) return;
  const added = Object.entries({ role: 'link', tabindex: '0' }).filter(([name]) => !link.hasAttribute(name));
  for (const [name, value] of added) link.setAttribute(name, value);
  link.setAttribute('data-orbis-added', added.map(([name]) => name).join(' '));
  link.setAttribute(hidden, link.getAttribute('href') ?? '');
  link.removeAttribute('href');
};

/** Where a link to another site goes. Apps on this server are not another site. */
export const otherSite = ({ protocol, hostname }: HTMLAnchorElement) =>
  /^https?:$/.test(protocol) && hostname !== window.location.hostname ? hostname.replace(/^www\./, '') : undefined;

/** Whether to say where the link goes. Themes show no hover boxes, an app is known by its name, and a label that names the site has said it already. */
export const saysSite = (link: HTMLAnchorElement, site: string) => {
  const label = `${link.textContent} ${link.getAttribute('aria-label') ?? ''}`.toLowerCase();
  return (
    !document.documentElement.dataset.orbisTheme && !link.closest('[data-app], [data-app-link]') && !label.includes(site.split('.').at(-2) ?? site)
  );
};

/**
 * Browsers show the address of a hovered link in a bubble over the page. Links give theirs up
 * while the mouse rests on them, and have it back before anything uses it. A link to another
 * site says so in a drop of its own, unless its label did.
 */
export function quietLinks(target: Document = document) {
  const over = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' || !(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>('a[href]');
    if (!link) return;
    const site = otherSite(link);
    hide(link);
    if (site && saysSite(link, site)) linkDrop().enter(link, site, event.clientX);
  };
  const move = (event: PointerEvent) => linkDrop().move(event.clientX);
  const leave = () => linkDrop().leave();
  const out = (event: PointerEvent) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest(`[${hidden}]`);
    if (link && !(event.relatedTarget instanceof Node && link.contains(event.relatedTarget))) {
      show(link);
      leave();
    }
  };
  const use = (event: Event) => {
    if (event instanceof PointerEvent && event.type === 'pointerdown' && event.button === 0 && !event.ctrlKey) return;
    for (const link of target.querySelectorAll(`[${hidden}]`)) show(link);
    if (event.type !== 'click' || !(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>('a[href]');
    if (link) setTimeout(() => link.matches('a[href]:hover') && hide(link));
  };
  const uses = ['pointerdown', 'click', 'auxclick', 'contextmenu', 'keydown'] as const;
  target.addEventListener('pointerover', over, true);
  target.addEventListener('pointerout', out, true);
  target.addEventListener('pointermove', move, { capture: true, passive: true });
  target.addEventListener('pointerdown', leave, true);
  target.addEventListener('scroll', leave, { capture: true, passive: true });
  for (const name of uses) target.addEventListener(name, use, true);
  return () => {
    target.removeEventListener('pointerover', over, true);
    target.removeEventListener('pointerout', out, true);
    target.removeEventListener('pointermove', move, true);
    target.removeEventListener('pointerdown', leave, true);
    target.removeEventListener('scroll', leave, true);
    linkDrop().remove();
    for (const name of uses) target.removeEventListener(name, use, true);
    for (const link of target.querySelectorAll(`[${hidden}]`)) show(link);
  };
}
