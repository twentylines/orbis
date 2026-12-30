import { useEffect, useState } from 'react';

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** How long somebody still has to wait, as minutes and seconds. Nothing once it is over. */
export function usePause() {
  const [{ now, until }, set] = useState({ now: 0, until: 0 });
  const waiting = until > now;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => set((pause) => ({ ...pause, now: Date.now() })), 250);
    return () => clearInterval(timer);
  }, [waiting]);
  const begin = (seconds: number) => {
    const start = Date.now();
    set({ now: start, until: start + seconds * 1000 });
  };
  return { left: waiting ? clock(Math.ceil((until - now) / 1000)) : undefined, begin };
}
