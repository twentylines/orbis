import { isRecord } from '@/common/values';

export function resultText(value: unknown, limit = 60_000) {
  const full = JSON.stringify(value ?? null);
  if (Buffer.byteLength(full) <= limit) return full;
  const result: Record<string, unknown> = { truncated: true };
  const entries = Object.entries(isRecord(value) ? value : { items: value }).filter(([, item]) => item !== undefined);
  let remaining = limit - Buffer.byteLength(JSON.stringify(result));
  const fields = entries
    .filter(([, item]) => !Array.isArray(item))
    .map(([key, item]) => ({ key, item, size: Buffer.byteLength(JSON.stringify({ [key]: item })) - 1 }))
    .sort((a, b) => a.size - b.size);
  for (const { key, item, size } of fields) {
    if (size <= remaining && key !== 'truncated' && key !== '__proto__') {
      result[key] = item;
      remaining -= size;
    }
  }
  for (const [key, items] of entries) {
    if (!Array.isArray(items) || key === 'truncated' || key === '__proto__') continue;
    const rows: unknown[] = [];
    let space = remaining - Buffer.byteLength(JSON.stringify({ [key]: [] }));
    for (const item of items) {
      const size = Buffer.byteLength(JSON.stringify(item ?? null)) + 1;
      if (size > space) break;
      space -= size;
      rows.push(item);
    }
    if (rows.length) {
      result[key] = rows;
      remaining = space;
    }
  }
  return JSON.stringify(result);
}
