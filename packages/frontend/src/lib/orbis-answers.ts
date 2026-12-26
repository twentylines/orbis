/** Orbis itself, not Sentinel or a proxy in its place. */
export async function orbisAnswers(signal: AbortSignal) {
  try {
    const response = await fetch('/api/health', {
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
    });
    return response.ok && !response.headers.has('X-Orbis-Console');
  } catch {
    return false;
  }
}
