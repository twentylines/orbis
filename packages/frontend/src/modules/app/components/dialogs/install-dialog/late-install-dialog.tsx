import { Suspense } from 'react';
import { useIdlePreload } from '@/lib/idle-preload';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import type { InstallDialogProps } from './install-dialog';

const dialog = createLazy(
  () => import('./install-dialog'),
  (module) => module.InstallDialog,
);

export function LateInstallDialog(props: InstallDialogProps) {
  const opened = useOpenedOnce(props.isOpen);
  useIdlePreload(dialog.preload);
  return opened ? (
    <Suspense fallback={null}>
      <dialog.Component {...props} />
    </Suspense>
  ) : null;
}
