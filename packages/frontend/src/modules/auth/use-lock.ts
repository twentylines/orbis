import { type SignInLock, signInLockSchema } from '@runtipi/common/schemas/signed-in';
import { useCallback, useEffect, useState } from 'react';
import { checked } from '@/lib/checked';
import { refusal, requestJson } from '@/lib/dashboard-json';

const open: SignInLock = { lock: null };
/** A server that does not answer locks nobody out here. */
export const readLock = async (signal?: AbortSignal) =>
  requestJson('/api/auth/lock', { signal, timeout: 5000, refused: refusal }).then(
    (value) => checked(signInLockSchema, value, 'The lock could not be read.'),
    () => undefined,
  );

/** Whether this device may sign in. While it may not, the page notices by itself when it is let in again. */
export function useLock(first: SignInLock = open) {
  const [lock, setLock] = useState(first);
  const check = useCallback(async () => {
    const now = await readLock().catch(() => undefined);
    if (now) setLock(now);
    return Boolean(now?.lock);
  }, []);
  const closed = lock.lock !== null;
  useEffect(() => {
    if (!closed) return;
    const ask = () => void check();
    const timer = setInterval(ask, 4000);
    window.addEventListener('focus', ask);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', ask);
    };
  }, [closed, check]);
  return { lock, check };
}
