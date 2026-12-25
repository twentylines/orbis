let left = 0;

/** The session, the server or an answered question ends this page. Nothing may hold it back any more. */
export function leaveForGood() {
  left = Date.now();
}
/** Runs out by itself, for a departure that never happened. */
export const leavingForGood = () => Date.now() - left < 15_000;
