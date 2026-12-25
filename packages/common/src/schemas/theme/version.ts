const number = '(0|[1-9]\\d{0,8})';
const label = '(?:0|[1-9]\\d{0,8}|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const pattern = new RegExp(`^${number}\\.${number}\\.${number}(?:-(${label}(?:\\.${label})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);

/** Semantic versioning 2.0.0, at most 60 characters. */
export function parseVersion(text: string) {
  const match = text.length <= 60 ? pattern.exec(text) : null;
  return match ? { numbers: [Number(match[1]), Number(match[2]), Number(match[3])] as const, labels: match[4]?.split('.') ?? [] } : null;
}

/** Below zero when `left` is older. Build information after + does not count, as in the standard. Unreadable versions are oldest. */
export function compareVersions(left: string, right: string): number {
  const [a, b] = [parseVersion(left), parseVersion(right)];
  if (!a || !b) return Number(Boolean(a)) - Number(Boolean(b));
  for (const at of [0, 1, 2] as const) if (a.numbers[at] !== b.numbers[at]) return a.numbers[at] - b.numbers[at];
  if (!a.labels.length || !b.labels.length) return Number(!a.labels.length) - Number(!b.labels.length);
  for (let at = 0; at < Math.max(a.labels.length, b.labels.length); at++) {
    const [one, two] = [a.labels[at], b.labels[at]];
    if (one === two) continue;
    if (one === undefined || two === undefined) return one === undefined ? -1 : 1;
    const digits = [/^\d+$/.test(one), /^\d+$/.test(two)];
    if (digits[0] && digits[1]) return Number(one) - Number(two);
    if (digits[0] !== digits[1]) return digits[0] ? -1 : 1;
    return one < two ? -1 : 1;
  }
  return 0;
}
