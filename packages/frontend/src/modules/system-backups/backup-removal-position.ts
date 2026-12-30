export function restoreBackupRemovalFocus(candidates: readonly (HTMLElement | null | undefined)[]) {
  const target = candidates.find(
    (candidate) => candidate?.isConnected && !candidate.matches(':disabled,[aria-disabled="true"]') && candidate.getClientRects().length,
  );
  if (!target) return false;
  target.focus({ preventScroll: true });
  return true;
}
