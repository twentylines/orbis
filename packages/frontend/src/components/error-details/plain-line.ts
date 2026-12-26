const longest = 240;
const longestPlain = 600;
const technical = /[0-9a-f]{12,}|\S{60,}|[{}]|\bexit (code|status)\b|: [^:]+: /i;

const sentences = (text: string) => text.split(/(?<=[.!?])(?<!\b(?:e\.g|i\.e|etc|vs)\.)\s+/);

const cut = (text: string) => {
  if (text.length <= longest / 2) return text;
  const part = text.split(/: |; /, 1)[0] ?? '';
  if (part.length >= 12 && part.length <= longest / 2) return part;
  return `${text.slice(0, longest / 2).replace(/\s+\S*$/, '')}…`;
};

/** The plain start of a reason, and whether it leaves something out. */
export function plainLine(error: string): { line: string; more: boolean } {
  const text = error.trim();
  const [first = ''] = text.split(/\r?\n/, 1);
  const parts = sentences(first);
  if (first === text && text.length <= longestPlain && !parts.some((part) => technical.test(part))) return { line: text, more: false };
  const said: string[] = [];
  for (const sentence of parts) {
    if (technical.test(sentence) || [...said, sentence].join(' ').length > longest) break;
    said.push(sentence);
  }
  const line = said.length ? said.join(' ') : cut(first);
  return { line: line.replace(/[:;,]$/, ''), more: line !== text };
}
