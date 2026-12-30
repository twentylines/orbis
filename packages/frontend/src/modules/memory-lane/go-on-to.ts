const replace = (copy: ChildNode, next: Node) => copy.replaceWith(next.cloneNode(true));

/**
 * Turns the copy of one drawn page into a copy of another and touches only what differs between the two. A new copy of a whole
 * page costs several frames of styles, and what was written into the copy since stays.
 */
export function goOnTo(copy: ChildNode, was: Node, next: Node) {
  if (was === next || was.isEqualNode(next)) return;
  if (!(copy instanceof Element && was instanceof Element && next instanceof Element) || was.tagName !== next.tagName) return replace(copy, next);
  for (const name of new Set([...was.getAttributeNames(), ...next.getAttributeNames()])) {
    const value = next.getAttribute(name);
    if (value === was.getAttribute(name)) continue;
    if (value === null) copy.removeAttribute(name);
    else copy.setAttribute(name, value);
  }
  const [parts, before, after] = [[...copy.childNodes], [...was.childNodes], [...next.childNodes]];
  if (parts.length !== before.length) return copy.replaceChildren(...after.map((node) => node.cloneNode(true)));
  let start = 0;
  let end = 0;
  const same = (left?: Node, right?: Node) => Boolean(left && right && left.isEqualNode(right));
  if (before.length !== after.length) {
    const most = Math.min(before.length, after.length);
    while (start < most && same(before[start], after[start])) start++;
    while (end < most - start && same(before[before.length - 1 - end], after[after.length - 1 - end])) end++;
  }
  const old = parts.slice(start, parts.length - end);
  const fresh = after.slice(start, after.length - end);
  const anchor = parts[parts.length - end] ?? null;
  old.forEach((node, at) => {
    const [from, to] = [before[start + at], fresh[at]];
    if (from && to) goOnTo(node, from, to);
    else node.remove();
  });
  for (const node of fresh.slice(old.length)) copy.insertBefore(node.cloneNode(true), anchor);
}
