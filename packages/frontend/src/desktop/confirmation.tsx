import { create } from 'zustand';
import { useEffect } from 'react';
import { useLocation } from 'react-router';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';

type Confirmation = { message: string; resolve: (accepted: boolean) => void };
const useConfirmation = create<{ pending: Confirmation | null }>(() => ({ pending: null }));

export function confirmDiscard(message: string): Promise<boolean> {
  if (useConfirmation.getState().pending) return Promise.resolve(false);
  return new Promise((resolve) => useConfirmation.setState({ pending: { message, resolve } }));
}

export function resolveConfirmation(accepted: boolean) {
  const pending = useConfirmation.getState().pending;
  useConfirmation.setState({ pending: null });
  pending?.resolve(accepted);
}

export function ConfirmationDialog() {
  const pending = useConfirmation((state) => state.pending);
  const { pathname } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: Navigating away must cancel the pending editor action.
  useEffect(() => () => resolveConfirmation(false), [pathname]);
  return (
    <ConfirmDialog
      size="sm"
      title="Discard unsaved changes?"
      submitLabel="Discard changes"
      cancelLabel="Keep editing"
      intent="danger"
      isOpen={Boolean(pending)}
      onClose={() => resolveConfirmation(false)}
      onConfirm={() => resolveConfirmation(true)}
    >
      {pending?.message}
    </ConfirmDialog>
  );
}
