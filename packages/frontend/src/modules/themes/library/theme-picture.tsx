import { useEffect, useState } from 'react';
import { dashboardFetch } from '@/lib/dashboard-session-transport';

/** Files of a theme are only read with a session, so a picture comes in through a request of its own. */
export function ThemePicture({ url }: { url: string }) {
  const [source, setSource] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let made: string | undefined;
    dashboardFetch(url, { credentials: 'same-origin', signal: controller.signal })
      .then((response) => (response.ok ? response.blob() : null))
      .then((blob) => {
        if (!blob || controller.signal.aborted) return;
        made = URL.createObjectURL(blob);
        setSource(made);
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      if (made) URL.revokeObjectURL(made);
    };
  }, [url]);
  return <div className="theme-picture">{source ? <img src={source} alt="" /> : null}</div>;
}
