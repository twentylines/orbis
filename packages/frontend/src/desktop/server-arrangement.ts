/** How the cards stand in the room they have: one tall row, a list, or low rows that keep every server in view. A popup always takes the low rows. */
export function arrangeServers(count: number, width: number, low = false): { look: 'tall' | 'list' | 'rows'; rows: number[] } {
  if (!low && width < 560 && count <= 4) return { look: 'list', rows: [count] };
  if (!low && width >= 560 && (count - 1) * 94 + 424 <= width) return { look: 'tall', rows: [count] };
  const most = width < 330 ? 2 : width < 560 ? 3 : Math.min(6, Math.max(3, Math.floor((width - 388) / 86) + 1));
  const lines = Math.ceil(count / most);
  const rows: number[] = [];
  for (let line = 0, left = count; line < lines; line += 1) {
    const cards = Math.ceil(left / (lines - line));
    rows.push(cards);
    left -= cards;
  }
  return { look: 'rows', rows };
}
