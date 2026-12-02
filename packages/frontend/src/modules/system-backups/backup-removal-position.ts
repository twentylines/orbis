import { placeAnchoredConfirmation, type AnchorRect } from '@/components/ui/Dialog/anchor-position';

export type BackupRemovalRect = AnchorRect;
export const placeBackupRemoval = placeAnchoredConfirmation;

export function restoreBackupRemovalFocus(candidates: readonly (HTMLElement | null | undefined)[]) {
  const target = candidates.find(
    (candidate) => candidate?.isConnected && !candidate.matches(':disabled,[aria-disabled="true"]') && candidate.getClientRects().length,
  );
  if (!target) return false;
  target.focus({ preventScroll: true });
  return true;
}
