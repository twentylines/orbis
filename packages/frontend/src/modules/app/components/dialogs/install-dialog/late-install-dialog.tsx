import { Suspense, useEffect } from 'react';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import type { InstallDialogProps } from './install-dialog';

const dialog = createLazy(
  () => import('./install-dialog'),
  (module) => module.InstallDialog,
);

/** Fetched with the page, because Install is often the first thing pressed there. */
export function LateInstallDialog(props: InstallDialogProps) {
  const opened = useOpenedOnce(props.isOpen);
  useEffect(() => void dialog.preload(), []);
  return opened ? (
    <Suspense fallback={null}>
      <dialog.Component {...props} />
    </Suspense>
  ) : null;
}
