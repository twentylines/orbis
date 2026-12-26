export async function interruptible<T>(signal: AbortSignal, start: () => Promise<T>) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([start(), stopped.promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
