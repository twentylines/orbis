import { useQueries } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { dashboardFetch } from './dashboard-session-transport';

async function readFile(address: string, signal: AbortSignal) {
  const response = await dashboardFetch(address, { credentials: 'same-origin', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
  if (!response.ok) throw new Error('This file could not be loaded.');
  return response.blob();
}
const settled = (files: { data: Blob | undefined; isPending: boolean }[]) =>
  files.some(({ isPending }) => isPending) ? null : files.map(({ data }) => data ?? null);

/**
 * Addresses for pictures and fonts of a widget or a theme. The dashboard signs in with a header, which an <img> or a font
 * cannot send, so the files are read here and shown from memory. `base` has to name one exact state of the files.
 */
export function useFileAddresses(base: string, paths: readonly string[]) {
  const files = useQueries({
    queries: paths.map((path) => ({
      queryKey: ['private-file', base, path],
      queryFn: ({ signal }: { signal: AbortSignal }) => readFile(base + path.split('/').map(encodeURIComponent).join('/'), signal),
      staleTime: 'static' as const,
      gcTime: 60_000,
      retry: 1,
    })),
    combine: settled,
  });
  const [addresses, setAddresses] = useState(new Map<string, string>());
  useEffect(() => {
    if (!files?.length) return;
    const made = new Map(files.flatMap((file, at) => (file && paths[at] ? [[paths[at], URL.createObjectURL(file)] as const] : [])));
    setAddresses(made);
    return () => {
      setAddresses(new Map());
      for (const address of made.values()) URL.revokeObjectURL(address);
    };
  }, [files, paths]);
  return useMemo(() => (path: string) => addresses.get(path), [addresses]);
}
