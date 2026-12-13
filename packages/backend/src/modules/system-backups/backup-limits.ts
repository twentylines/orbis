export const fullBackupLimits = {
  entries: 250_000,
  pathBytes: 32 * 1024 * 1024,
  manifestBytes: 64 * 1024 * 1024,
  reserveBytes: 256 * 1024 * 1024,
  reserveInodes: 64,
} as const;

// Btrfs allocates inodes dynamically and reports both counters as zero.
// A fixed-size inode pool with zero free entries is still exhausted.
export function hasInodeLimit(stat: { files: number | bigint; ffree: number | bigint }) {
  return Number(stat.files) !== 0 || Number(stat.ffree) !== 0;
}
