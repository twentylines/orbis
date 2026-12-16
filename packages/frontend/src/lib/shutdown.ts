import { useEffect, useState } from 'react';

export type Shutdown = 'stop-orbis' | 'shutdown';

// Hidden dashboard tabs pause their event streams. Pass on the accepted
// action without persisting it across a later startup or sharing credentials.
export function announceShutdown(action: Shutdown) {
  try {
    const channel = new BroadcastChannel('orbis-power');
    channel.postMessage(action);
    channel.close();
  } catch {
    // Active dashboards also receive the Host acknowledgement over SSE.
  }
}

export function useShutdown() {
  const [shutdown, setShutdown] = useState<Shutdown>();
  useEffect(() => {
    const stopOrbis = () => setShutdown('stop-orbis');
    const stopHost = () => setShutdown('shutdown');
    window.addEventListener('orbis-shutdown', stopOrbis);
    window.addEventListener('host-shutdown', stopHost);
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel('orbis-power');
      channel.onmessage = ({ data }) => {
        if (data === 'stop-orbis' || data === 'shutdown') setShutdown(data);
      };
    } catch {
      // BroadcastChannel is optional.
    }
    return () => {
      window.removeEventListener('orbis-shutdown', stopOrbis);
      window.removeEventListener('host-shutdown', stopHost);
      channel?.close();
    };
  }, []);
  return shutdown;
}
