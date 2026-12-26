import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SentinelConsole } from '@/modules/settings/containers/sentinel-console';
import { showCachedLook } from '@/desktop/cached-look';
import { Standby } from '@/modules/settings/containers/standby';

const panel = document.getElementById('recovery-content');
if (panel) {
  const inSentinel = /^\/recovery\/?$/.test(window.location.pathname);
  if (!inSentinel) showCachedLook();
  createRoot(panel).render(<QueryClientProvider client={new QueryClient()}>{inSentinel ? <SentinelConsole /> : <Standby />}</QueryClientProvider>);
}
