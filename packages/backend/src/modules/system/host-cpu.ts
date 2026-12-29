type CpuCounter = { total: number; idle: number };
export type CpuSnapshot = Map<string, CpuCounter>;

export function reportedCpuModel(input: string | null): string | null {
  const model = input?.match(/^(?:model name|Processor)[ \t]*:[ \t]*(\S[^\r\n]*)/m)?.[1];
  return model?.trim().replace(/\s+/g, ' ').slice(0, 200) || null;
}

export function reportedCpuClockGHz(input: string | null): number | null {
  if (!input) return null;
  const samples = [...input.matchAll(/^cpu MHz\s*:\s*(\d+(?:\.\d+)?)\s*$/gm)].map((match) => Number(match[1]));
  if (!samples.length || samples.some((mhz) => !Number.isFinite(mhz) || mhz <= 0 || mhz > 100_000)) return null;
  return samples.reduce((sum, mhz) => sum + mhz, 0) / samples.length / 1000;
}

/** The cores of the chip. Each of them may run two threads, which Linux counts as processors. */
export function reportedCpuCores(input: string | null): number | null {
  const cores = new Set(
    (input ?? '').split(/\n\s*\n/).map((block) => {
      const core = block.match(/^core id\s*:\s*(\d+)/m)?.[1];
      return core && `${block.match(/^physical id\s*:\s*(\d+)/m)?.[1] ?? 0}:${core}`;
    }),
  );
  cores.delete(undefined);
  return cores.size || null;
}

export function parseHostCpuStat(input: string): CpuSnapshot {
  const counters: CpuSnapshot = new Map();
  for (const line of input.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const name = fields[0];
    if (!name || !/^cpu\d*$/.test(name)) continue;
    const values = fields.slice(1, 9).map(Number);
    if (values.length < 4 || values.some((value) => !Number.isFinite(value) || value < 0)) continue;
    counters.set(name, {
      total: values.reduce((sum, value) => sum + value, 0),
      idle: (values[3] ?? 0) + (values[4] ?? 0),
    });
  }
  return counters;
}

export function cpuUsage(previous: CpuSnapshot | null, current: CpuSnapshot): { totalPercent: number | null; perCorePercent: (number | null)[] } {
  const usage = (name: string): number | null => {
    const before = previous?.get(name);
    const now = current.get(name);
    if (!before || !now) return null;
    const elapsed = now.total - before.total;
    const idle = now.idle - before.idle;
    if (elapsed <= 0 || idle < 0 || idle > elapsed) return null;
    return Math.min(100, Math.max(0, ((elapsed - idle) / elapsed) * 100));
  };
  return {
    totalPercent: usage('cpu'),
    perCorePercent: [...current.keys()]
      .filter((name) => name !== 'cpu')
      .sort((left, right) => Number(left.slice(3)) - Number(right.slice(3)))
      .map(usage),
  };
}
