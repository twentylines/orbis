export function namesOf(value: unknown, parts: Set<string>, classes: Set<string>) {
  if (!value || typeof value !== 'object') return;
  const { type, name, classes: own } = value as { type?: unknown; name?: unknown; classes?: unknown };
  if (type === 'part' && typeof name === 'string') parts.add(name);
  if (Array.isArray(own)) for (const each of own) classes.add(String(each));
  for (const inner of Object.values(value)) namesOf(inner, parts, classes);
}

/** The rules of a theme that these parts and classes need, which is a small piece of it. */
export function usedCss(css: string, parts: ReadonlySet<string>, classes: ReadonlySet<string>) {
  const known = (selector: string) =>
    [...selector.matchAll(/\[(part|data-own)~?="([^"]+)"\]/g)].every(([, kind, name]) => (kind === 'part' ? parts : classes).has(name ?? ''));
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const isUnused = (rule: CSSRule) =>
    rule instanceof CSSStyleRule
      ? !rule.selectorText.split(/,(?![^(]*\))/).some(known)
      : 'cssRules' in rule && !(rule instanceof CSSKeyframesRule) && !(rule.cssRules as CSSRuleList).length;
  const thin = (group: Pick<CSSStyleSheet, 'cssRules' | 'deleteRule'>) => {
    for (let at = group.cssRules.length - 1; at >= 0; at--) {
      const rule = group.cssRules[at];
      if (!rule) continue;
      if (rule instanceof CSSGroupingRule) thin(rule);
      if (isUnused(rule)) group.deleteRule(at);
    }
  };
  thin(sheet);
  const text = () => [...sheet.cssRules].map(({ cssText }) => cssText).join('\n');
  const values = (group: { cssRules: CSSRuleList }, used: string): boolean =>
    [...group.cssRules].reduce((changed, rule) => {
      // Firefox counts a style rule as a group as well.
      if (!(rule instanceof CSSStyleRule)) return (rule instanceof CSSGroupingRule && values(rule, used)) || changed;
      const idle = [...rule.style].filter((name) => name.startsWith('--') && !name.startsWith('--theme-') && !used.includes(`var(${name}`));
      for (const name of idle) rule.style.removeProperty(name);
      return changed || idle.length > 0;
    }, false);
  while (values(sheet, text()));
  const used = [...sheet.cssRules]
    .flatMap((rule) => (rule instanceof CSSFontFaceRule || rule instanceof CSSKeyframesRule ? [] : [rule.cssText]))
    .join('\n');
  for (let at = sheet.cssRules.length - 1; at >= 0; at--) {
    const rule = sheet.cssRules[at];
    const name =
      rule instanceof CSSKeyframesRule
        ? rule.name
        : rule instanceof CSSFontFaceRule
          ? rule.style.getPropertyValue('font-family').replace(/["']/g, '')
          : null;
    if (name !== null && !used.includes(name)) sheet.deleteRule(at);
  }
  return text();
}
