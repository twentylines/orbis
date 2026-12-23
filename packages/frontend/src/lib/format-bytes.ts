const units = ['B', 'KB', 'MB', 'GB', 'TB'];

export function formatBytes(value: number | null) {
  if (value === null || !Number.isFinite(value) || value < 0) return 'Unavailable';
  const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10));
  return `${(value / 1024 ** index).toFixed(index > 0 ? 1 : 0)} ${units[index]}`;
}
