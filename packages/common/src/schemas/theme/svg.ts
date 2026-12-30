import { limits } from './basics.js';

const elements = new Set(
  `svg g defs symbol use title desc path rect circle ellipse line polyline polygon text tspan textPath linearGradient radialGradient stop pattern
  clipPath mask marker filter feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight
  feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting
  feSpotLight feTile feTurbulence style`.split(/\s+/),
);
const namespaces: Record<string, string> = { xmlns: 'http://www.w3.org/2000/svg', 'xmlns:xlink': 'http://www.w3.org/1999/xlink' };
const tag = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[A-Za-z_][\w:.-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
const attribute = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
/** Entities and escapes could hide a word from this check, so only what a drawing needs is known. */
const entity = /&(?!(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-f]{1,6});)/i;
const outside = /url\(\s*(?!["']?#)|@import|@font-face|expression\(|image-set\(|image\(|src\(|\\/i;

const still = ['animate', 'animateMotion', 'animateTransform', 'set'];
const fixOf = (name: string) =>
  still.includes(name)
    ? 'Keep the drawing still, and move the part that shows it with @keyframes in theme.css.'
    : name === 'image'
      ? 'Draw it with shapes, or save it as a png of its own.'
      : 'Use shapes, text, gradients, masks and filters.';

/** A drawing is only ever shown as a picture. It holds nothing that could run or load something. */
export function checkSvg(source: string): [string, string] | null {
  if (source.length > limits.textBytes) return [`This drawing is larger than ${limits.textBytes / 1024} KB.`, 'Use fewer or shorter paths.'];
  const text = source
    .replace(/^\uFEFF/, '')
    .replace(/^\s*<\?xml\s[^?<>]*\?>/, '')
    .replace(/<!--(?:(?!--)[\s\S])*-->/g, ' ');
  const open: string[] = [];
  let first = true;
  let at = 0;
  while (at < text.length) {
    const next = text.indexOf('<', at);
    const words = text.slice(at, next < 0 ? text.length : next);
    if (!open.length && words.trim()) return ['Something stands outside of <svg>.', 'Remove it.'];
    if (entity.test(words)) return ['An & in this drawing is not written as text.', 'Write &amp;.'];
    if (open.at(-1) === 'style' && (outside.test(words) || words.includes('&')))
      return ['The style of this drawing loads something.', 'Use only colours, sizes and url(#id).'];
    if (next < 0) break;
    tag.lastIndex = next;
    const found = tag.exec(text);
    if (!found)
      return [`This is not a drawing at "${text.slice(next, next + 40).trim()}".`, 'Close every element and write every attribute with quotes.'];
    const [, closes, name = '', given = '', alone] = found;
    at = tag.lastIndex;
    if (closes) {
      if (given || alone || open.pop() !== name) return [`</${name}> closes nothing.`, 'Close the elements in the order they were opened.'];
      continue;
    }
    if (!elements.has(name)) return [`<${name}> is not allowed in a drawing.`, fixOf(name)];
    if (first ? name !== 'svg' : !open.length) return ['A drawing is one <svg>.', 'Put everything inside it.'];
    if (open.at(-1) === 'style') return ['There is an element inside <style>.', 'Close it first.'];
    let sized = false;
    for (const [, key = '', double, single] of given.matchAll(attribute)) {
      const value = double ?? single ?? '';
      const plain = key.toLowerCase();
      if (plain.startsWith('xmlns')) {
        if (namespaces[key] !== value) return [`${key}="${value}" is not known.`, 'Write xmlns="http://www.w3.org/2000/svg".'];
        if (key === 'xmlns') sized = true;
        continue;
      }
      if (plain.startsWith('on') || plain === 'src' || plain === 'base' || plain === 'xml:base')
        return [`"${key}" is not allowed in a drawing.`, 'Remove it.'];
      if ((plain === 'href' || plain.endsWith(':href')) && !/^#[\w-]+$/.test(value))
        return [`"${key}" leads out of this drawing.`, 'Point to something inside it: href="#id".'];
      if (entity.test(value) || outside.test(value) || /&#|javascript:|data:/i.test(value))
        return [`The value of "${key}" is not allowed in a drawing.`, 'Write it plainly, with url(#id) for gradients and masks.'];
      if (name === 'svg' && first && (key === 'width' || key === 'height') && Number.parseFloat(value) > limits.imageSide)
        return [`This drawing is ${value} wide or high.`, `Use at most ${limits.imageSide}, and a viewBox.`];
    }
    if (first) {
      if (!sized) return ['The <svg> has no xmlns.', 'Write <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">.'];
      if (!/\sviewBox\s*=/.test(given)) return ['The <svg> has no viewBox.', 'Write for example viewBox="0 0 100 100".'];
    }
    first = false;
    if (!alone) open.push(name);
  }
  if (first) return ['This drawing is empty.', 'Write <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">…</svg>.'];
  return open.length ? [`<${open.at(-1)}> is never closed.`, `Add </${open.at(-1)}>.`] : null;
}
