/** `open` outlives a reload of this tab. `unseen` is an answer nobody has read yet, also after the browser was closed. */
type Kept = 'open' | 'unseen';
const place = (kind: Kept) => (kind === 'open' ? sessionStorage : localStorage);
const key = (kind: Kept, userId: number) => `orbis-ask-${kind}:${userId}`;

export function keptConversation(kind: Kept, userId: number) {
  try {
    return place(kind).getItem(key(kind, userId)) ?? undefined;
  } catch {
    return undefined;
  }
}
export function keepConversation(kind: Kept, userId: number, id: string) {
  try {
    place(kind).setItem(key(kind, userId), id);
  } catch {
    // The conversation is still under the earlier ones.
  }
}
export function dropConversation(kind: Kept, userId: number, id: string) {
  try {
    if (keptConversation(kind, userId) === id) place(kind).removeItem(key(kind, userId));
  } catch {
    // Nothing was kept without storage.
  }
}
