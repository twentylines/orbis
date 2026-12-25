type Start = { id: string; look: string; at: number };
const key = 'orbis-theme-starts';
/** Younger starts may still be going on in another tab. */
const settledAfter = 15_000;
const forgottenAfter = 24 * 60 * 60_000;
const allowed = 2;

const read = (): Start[] => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(value)
      ? value.filter(
          (start): start is Start => typeof start?.look === 'string' && typeof start.at === 'number' && Date.now() - start.at < forgottenAfter,
        )
      : [];
  } catch {
    return [];
  }
};
const write = (starts: Start[]) => {
  try {
    if (starts.length) localStorage.setItem(key, JSON.stringify(starts.slice(-10)));
    else localStorage.removeItem(key);
  } catch {
    // Without storage a look that stops the browser is left with ?look=default.
  }
};

/** A look that stopped the browser twice before Orbis was ready is not tried a third time by itself. */
export const keepsFailing = (look: string) => read().filter((start) => start.look === look && Date.now() - start.at > settledAfter).length >= allowed;
export const forgiveStarts = (look: string) => write(read().filter((start) => start.look !== look));

/** Written before a look is shown and taken back once Orbis works with it, or when the page is left in the usual way. */
export function recordStart(look: string) {
  const id = Math.random().toString(36).slice(2);
  write([...read(), { id, look, at: Date.now() }]);
  const left = () => write(read().filter((start) => start.id !== id));
  window.addEventListener('pagehide', left, { once: true });
  return () => {
    window.removeEventListener('pagehide', left);
    forgiveStarts(look);
  };
}
