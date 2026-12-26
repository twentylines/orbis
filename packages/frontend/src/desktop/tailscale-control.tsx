import { Suspense } from 'react';
import { createLazy } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';
import { usePlatformAccess } from './platform-access-context';
import { tailscaleServiceAvailable } from './platform-access';

const tailscaleAccessControl = createLazy(
  () => import('./tailscale-access'),
  (module) => module.TailscaleAccessControl,
);
const TailscaleAccessControlInner = tailscaleAccessControl.Component;

export function TailscaleAccessControl({ place }: { place?: 'bar' | 'menu' }) {
  const access = usePlatformAccess();
  const available = tailscaleServiceAvailable(access.status);
  useIdlePreload(tailscaleAccessControl.preload, available || access.detected);
  if (!available) return null;
  return (
    <Suspense fallback={null}>
      <TailscaleAccessControlInner place={place} />
    </Suspense>
  );
}
