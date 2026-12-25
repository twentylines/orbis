let left: { at: number } | undefined;

/** The session, the server or an answered question ends this page. Nothing may hold it back any more. */
export function leaveForGood() {
  left = { at: Date.now() };
}
/** Runs out by itself, for a departure that never happened. */
export const leavingForGood = () => left !== undefined && Date.now() - left.at < 15_000;

export function cancelCurrentDeparture() {
  const current = left;
  return () => {
    if (left === current) left = undefined;
  };
}
