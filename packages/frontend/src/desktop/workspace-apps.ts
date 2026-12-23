export const maximumHomePins = 512;

export function validHomePins(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maximumHomePins &&
    new Set(value).size === value.length &&
    value.every((urn) => typeof urn === 'string' && urn.length > 2 && urn.length <= 180 && /^[^:]+:[^:]+$/.test(urn))
  );
}

export function homeApps<T extends { info: { urn: string } }>(installed: T[], pins: string[], showAll: boolean): T[] {
  const positions = new Map(pins.map((urn, index) => [urn, index]));
  const ordered = [...installed].sort(
    (left, right) => (positions.get(left.info.urn) ?? Number.POSITIVE_INFINITY) - (positions.get(right.info.urn) ?? Number.POSITIVE_INFINITY),
  );
  if (showAll) return ordered;
  return ordered.filter(({ info }) => positions.has(info.urn));
}
