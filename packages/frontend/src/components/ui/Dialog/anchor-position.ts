export type AnchorRect = { left: number; top: number; right: number; bottom: number };
type ConfirmationPoint = { x: number; y: number };

export function placeAnchoredConfirmation(
  anchor: AnchorRect,
  content: { width: number; height: number },
  boundary: AnchorRect,
  expandFromButton = false,
  choices?: ConfirmationPoint,
  openingSide?: 'top' | 'bottom',
) {
  const inset = 8;
  const left = boundary.left + inset;
  const top = boundary.top + inset;
  const right = Math.max(left, boundary.right - inset);
  const bottom = Math.max(top, boundary.bottom - inset);
  const width = Math.min(Math.max(0, content.width), right - left);
  if (choices) {
    // Keep the space between Cancel and Confirm over the trigger. Only the
    // supporting details change sides when the row is near the bottom.
    const center = (anchor.top + anchor.bottom) / 2;
    const down = center - choices.y;
    const up = center + choices.y - content.height;
    const below = openingSide ? openingSide === 'bottom' : down + content.height <= bottom || bottom - center >= center - top;
    return {
      left: Math.max(left, Math.min((anchor.left + anchor.right) / 2 - choices.x, right - width)),
      top: Math.max(top, Math.min(below ? down : up, bottom - content.height)),
      width,
      maxHeight: bottom - top,
      side: below ? ('bottom' as const) : ('top' as const),
    };
  }
  if (expandFromButton) {
    const buttonBottom = Math.min(boundary.bottom, anchor.bottom);
    const buttonTop = Math.max(top, anchor.top);
    const above = Math.max(0, buttonBottom - top);
    const below = Math.max(0, bottom - buttonTop);
    const downward = openingSide ? openingSide === 'bottom' : above < content.height && below > above;
    const maxHeight = bottom - top;
    const height = Math.min(content.height, maxHeight);
    const centered = (anchor.left + anchor.right - width) / 2;
    return {
      left: Math.max(left, Math.min(centered, right - width)),
      // It stays on the edge of the button until it needs more room than there is on that side.
      top: downward ? Math.min(buttonTop, bottom - height) : Math.max(top, buttonBottom - height),
      width,
      maxHeight,
      side: downward ? ('bottom' as const) : ('top' as const),
    };
  }
  const below = Math.max(0, bottom - anchor.bottom - inset);
  const above = Math.max(0, anchor.top - inset - top);
  const side = openingSide ?? (below >= content.height || below >= above ? 'bottom' : 'top');
  const space = side === 'bottom' ? below : above;
  const maxHeight = space >= Math.min(140, bottom - top) ? space : bottom - top;
  const height = Math.min(content.height, maxHeight);
  return {
    left: Math.max(left, Math.min(anchor.right - width, right - width)),
    top: Math.max(top, Math.min(side === 'bottom' ? anchor.bottom + inset : anchor.top - inset - height, bottom - height)),
    width,
    maxHeight,
    side,
  };
}
