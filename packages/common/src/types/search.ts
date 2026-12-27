export const normaliseSearch = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const maxWord = 32;
const scratch = () => [new Uint8Array(maxWord + 1), new Uint8Array(maxWord + 1), new Uint8Array(maxWord + 1)] as const;

function distance(a: string, b: string, limit: number, rows: ReturnType<typeof scratch>): number {
  const outside = limit + 1;
  if (Math.abs(a.length - b.length) > limit) return outside;
  let [older, previous, current] = rows;
  for (let j = 0; j <= Math.min(b.length, limit + 1); j++) previous[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const start = Math.max(1, i - limit);
    const end = Math.min(b.length, i + limit);
    current[start - 1] = start === 1 ? i : outside;
    if (end < b.length) current[end + 1] = outside;
    let minimum = outside;
    for (let j = start; j <= end; j++) {
      let value = Math.min(
        (previous[j] ?? outside) + 1,
        (current[j - 1] ?? outside) + 1,
        (previous[j - 1] ?? outside) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, (older[j - 2] ?? outside) + 1);
      current[j] = value;
      minimum = Math.min(minimum, value);
    }
    if (minimum > limit) return outside;
    const reuse = older;
    older = previous;
    previous = current;
    current = reuse;
  }
  return previous[b.length] ?? outside;
}

/** Compile once per query; cap fuzzy work per result and keep literal matches ahead of corrections. */
export function createSearchMatcher(query: string) {
  const needle = normaliseSearch(query.slice(0, 160)).slice(0, 80);
  const compact = needle.replaceAll(' ', '');
  const terms = needle.split(' ').filter(Boolean).slice(0, 8);
  let rows: ReturnType<typeof scratch> | undefined;
  return (label: string, details = ''): number => {
    if (!needle) return 1;
    const title = normaliseSearch(label.slice(0, 512));
    const joinedTitle = title.replaceAll(' ', '');
    if (title === needle) return 1000;
    if (joinedTitle === compact) return 950;
    if (title.startsWith(needle) || joinedTitle.startsWith(compact)) return 850;
    if (title.includes(needle) || joinedTitle.includes(compact)) return 750;
    const text = `${title} ${normaliseSearch(details.slice(0, 4096))}`;
    const words = text.split(' ', 129).filter(Boolean).slice(0, 128);
    let candidates: Set<string> | undefined;
    let total = 0;
    for (const term of terms) {
      if (words.includes(term)) total += 100;
      else if (words.some((word) => word.startsWith(term))) total += 75;
      else if (text.includes(term)) total += 60;
      else {
        if (term.length < 4 || term.length > maxWord) return 0;
        candidates ??= new Set(words).add(joinedTitle);
        rows ??= scratch();
        const limit = term.length >= 7 ? 2 : 1;
        let best = 0;
        for (const word of candidates) {
          if (word.length > maxWord) continue;
          const edits = distance(term, word, limit, rows);
          if (edits <= limit) best = Math.max(best, 50 - edits * 10);
          if (best === 50) break;
        }
        if (!best) return 0;
        total += best;
      }
    }
    return total / terms.length;
  };
}
