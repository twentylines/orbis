/**
 * Page styles answer to the screen. Inside a window they must answer to the window, so size queries are
 * repeated as container queries for windows and kept out of them in their original form.
 */
const windowSelector = '[data-page-frame] *';
const outside = `:where(:not(${windowSelector}))`;
const sizeFeature =
  /^\(\s*(?:(?:min|max)-)?(?:width|height|aspect-ratio)\s*(?::|[<>=])|^\(\s*orientation\s*:|^\(\s*[\d.]+[a-z]*\s*[<>]=?\s*(?:width|height)/;
const screenUnits = /(\d)[dsl]?v([hw])\b/g;

function split(text: string, separator: string) {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] === '(' || text[at] === '[') depth++;
    else if (text[at] === ')' || text[at] === ']') depth--;
    else if (!depth && text.startsWith(separator, at)) {
      parts.push(text.slice(start, at));
      start = at + separator.length;
      at = start - 1;
    }
  }
  return [...parts, text.slice(start)].map((part) => part.trim());
}

/** Each alternative of a media query, as the part a window answers and the part the device answers. */
export function windowConditions(query: string) {
  const alternatives = split(query, ',').map((alternative) => {
    const features = split(alternative, ' and ');
    return {
      container: features.filter((feature) => sizeFeature.test(feature)).join(' and '),
      media: features.filter((feature) => !sizeFeature.test(feature)).join(' and '),
    };
  });
  return alternatives.some(({ container }) => container) ? alternatives : null;
}

export function outsideWindows(selector: string) {
  return split(selector, ',')
    .map((part) => {
      const pseudo = part.search(/::[\w-]+(?:\([^)]*\))?(?::[\w-]+)*$/);
      return pseudo < 0 ? `${part}${outside}` : `${part.slice(0, pseudo)}${outside}${part.slice(pseudo)}`;
    })
    .join(', ');
}

const rulesOf = (rule: CSSRule) => ('cssRules' in rule ? (rule.cssRules as CSSRuleList) : undefined);

function keepOutside(rules: CSSRuleList) {
  for (const rule of Array.from(rules)) {
    if (rule instanceof CSSStyleRule) rule.selectorText = outsideWindows(rule.selectorText);
    else {
      const inner = rulesOf(rule);
      if (inner && !(rule instanceof CSSKeyframesRule)) keepOutside(inner);
    }
  }
}

function adaptRules(owner: CSSStyleSheet | CSSGroupingRule) {
  for (let index = owner.cssRules.length - 1; index >= 0; index--) {
    const rule = owner.cssRules[index];
    if (!rule) continue;
    if (rule instanceof CSSMediaRule) {
      const conditions = windowConditions(rule.conditionText);
      if (conditions) {
        const body = Array.from(rule.cssRules, (inner) => inner.cssText)
          .join('\n')
          .replace(screenUnits, '$1cq$2');
        keepOutside(rule.cssRules);
        for (const { container, media } of [...conditions].reverse()) {
          const scoped = container ? `@container orbis-window ${container} {${body}}` : `@container orbis-window (min-width: 0px) {${body}}`;
          owner.insertRule(media ? `@media ${media} {${scoped}}` : scoped, index + 1);
        }
        continue;
      }
    }
    if (rule instanceof CSSStyleRule) {
      screenUnits.lastIndex = 0;
      if (screenUnits.test(rule.style.cssText)) {
        const sized = Array.from(rule.style)
          .filter((name) => /\d[dsl]?v[hw]\b/.test(rule.style.getPropertyValue(name)))
          .map(
            (name) =>
              `${name}: ${rule.style.getPropertyValue(name).replace(screenUnits, '$1cq$2')} ${rule.style.getPropertyPriority(name) ? '!important' : ''}`,
          );
        if (sized.length) owner.insertRule(`@container orbis-window (min-width: 0px) {${rule.selectorText} {${sized.join(';')}}}`, index + 1);
      }
      continue;
    }
    if (rule instanceof CSSGroupingRule) adaptRules(rule);
  }
}

const adapted = new WeakSet<CSSStyleSheet>();

export function adaptSheets() {
  for (const sheet of Array.from(document.styleSheets)) {
    if (adapted.has(sheet)) continue;
    try {
      if (!sheet.cssRules) continue;
    } catch {
      continue;
    }
    adapted.add(sheet);
    if (sheet.ownerNode instanceof Element && sheet.ownerNode.hasAttribute('data-orbis-theme-style')) continue;
    try {
      adaptRules(sheet);
    } catch (error) {
      console.warn('A page style could not be adapted to windows.', error);
    }
  }
}

/** Page styles arrive with their page. Each is adapted before the frame that would show it. */
export function followSheets() {
  adaptSheets();
  const observer = new MutationObserver((records) => {
    for (const record of records)
      for (const node of record.addedNodes) {
        if (node instanceof HTMLLinkElement && node.rel === 'stylesheet' && !node.sheet) node.addEventListener('load', adaptSheets, { once: true });
        else if (node instanceof HTMLStyleElement || node instanceof HTMLLinkElement) adaptSheets();
      }
  });
  observer.observe(document.head, { childList: true });
  return () => observer.disconnect();
}
