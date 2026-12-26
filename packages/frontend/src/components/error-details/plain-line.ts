const longest = 240;
const longestPlain = 600;
/** What a message that goes away by itself says at once. */
export const briefly = 180;
const technical = /[0-9a-f]{12,}|\S{60,}|[{}]|\bexit (code|status)\b|: [^:]+: /i;

const abbreviation = /(?:^|\s)(?:e\.g|i\.e|etc|vs)\.$/;

function sentences(text: string) {
  const found: string[] = [];
  let from = 0;
  for (const { index } of text.matchAll(/[.!?]\s/g)) {
    const sentence = text.slice(from, index + 1);
    if (abbreviation.test(sentence)) continue;
    found.push(sentence.trim());
    from = index + 1;
  }
  return [...found, text.slice(from).trim()].filter(Boolean);
}

const cut = (text: string) => {
  if (text.length <= longest / 2) return text;
  const part = text.split(/: |; /, 1)[0] ?? '';
  if (part.length >= 12 && part.length <= longest / 2) return part;
  return `${text.slice(0, longest / 2).replace(/\s+\S*$/, '')}…`;
};

/** The plain start of a reason, and whether it leaves something out. */
export function plainLine(error: string, room = longestPlain): { line: string; more: boolean } {
  const text = error.trim();
  const [first = ''] = text.split(/\r?\n/, 1);
  const parts = sentences(first);
  if (first === text && text.length <= room && !parts.some((part) => technical.test(part))) return { line: text, more: false };
  const said: string[] = [];
  for (const sentence of parts) {
    if (technical.test(sentence) || [...said, sentence].join(' ').length > Math.min(longest, room)) break;
    said.push(sentence);
  }
  const line = said.length ? said.join(' ') : cut(first);
  return { line: line.replace(/[:;,]$/, ''), more: line !== text };
}
