import { drawnWindow, type LookChange } from '@runtipi/common/schemas/look-change';

/** What the card is called. It comes from what Orbis worked out, not from the words of the model. */
export function lookTitle(look: LookChange | undefined, input: Record<string, unknown>): { title?: string; subject?: { name: string; app: string } } {
  if (!look) return {};
  const parts = Object.keys(look).filter((part) => part !== 'photo');
  const back = input.undo === true ? ' back' : '';
  if (look.colours) {
    const { before, after } = look.colours;
    const isTheme = before.theme !== after.theme && !after.name.startsWith(`${before.name} copy`);
    const isCopy = after.name === `${before.name} (edited)` || after.name.startsWith(`${before.name} copy`) || after.name === before.name;
    if (isCopy && parts.length === 1 && !back) return { title: `Change the colours of ${before.name}` };
    return { title: isTheme || parts.length > 1 ? `Change the look${back} to ${after.name}` : `Change the colours${back} to ${after.name}` };
  }
  if (parts.length > 1) return { title: back ? 'Put the desktop back' : 'Change the desktop' };
  const window = drawnWindow(look.windows);
  if (window) {
    const { app, name, screen, before, after } = window;
    const subject = { name, app };
    const isFull = after.width >= screen.width && after.height >= screen.height;
    if (isFull) return { subject, title: `Open ${name} in full size` };
    if (!before) return { subject, title: `Open ${name} in a window` };
    const middle = (after.x + after.width / 2) / screen.width;
    const moved = before.x !== after.x || before.y !== after.y;
    const centred = Math.abs(before.x + before.width / 2 - after.x - after.width / 2) < 2;
    if (!moved || centred) return { subject, title: `Change the size of ${name}` };
    return { subject, title: `Move ${name} to the ${middle < 0.4 ? 'left' : middle > 0.6 ? 'right' : 'middle'}` };
  }
  if (look.wallpaper || look.photo) return { title: back ? 'Put the wallpaper back' : 'Change the wallpaper' };
  return back ? { title: 'Put the desktop back' } : {};
}
