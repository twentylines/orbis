import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SentinelConsole } from '@/modules/settings/containers/sentinel-console';
import { SentinelStandby } from '@/modules/settings/containers/sentinel-standby';

const panel = document.getElementById('recovery-content');
if (panel) {
  createRoot(panel).render(
    <QueryClientProvider client={new QueryClient()}>
      {/^\/recovery\/?$/.test(window.location.pathname) ? <SentinelConsole /> : <SentinelStandby />}
    </QueryClientProvider>,
  );
}
