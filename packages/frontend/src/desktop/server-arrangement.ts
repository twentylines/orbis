/** The gap between two cards, also in the styles. */
export const cardGap = 10;

export type ServerArrangement = {
  look: 'tall' | 'list' | 'low';
  narrow: boolean;
  /** The cards keep their width and the row moves sideways. */
  scroll: boolean;
  open: number;
  closed: number;
};

export const needsScroll = (count: number, width: number, open: number, closed: number) => open + (count - 1) * (closed + cardGap) > width;

/** How the cards stand in the room they have: one row that moves sideways once it is too long, or a list for a few servers on a phone. */
export function arrangeServers(count: number, width: number, low = false): ServerArrangement {
  const narrow = width < 560;
  if (!low && narrow && count <= 4) return { look: 'list', narrow, scroll: false, open: 0, closed: 0 };
  const look = low || narrow ? 'low' : 'tall';
  const [open, closed] = look === 'tall' ? [484, 108] : narrow ? [212, 88] : [400, 92];
  // Up to four may stand a little closer before the row starts to move.
  return { look, narrow, scroll: needsScroll(count, width, open, look === 'tall' && count <= 4 ? 84 : closed), open, closed };
}

/** Where the row has to stand so that the chosen card is in the middle. */
export const centreOf = (index: number, width: number, { open, closed }: Pick<ServerArrangement, 'open' | 'closed'>) =>
  Math.max(0, index * (closed + cardGap) - (width - open) / 2);
