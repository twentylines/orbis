import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { useThemed } from '@/modules/themes/theme-box';
import { useOptionalCluster } from './cluster';
import { orderPower, usePowerOrders } from './server-power';
import './wake-server.css';

const goodbye = 420;

/** Turns a suspended server on. The same button shows that it is on its way, until the server is back. */
export function WakeServer({ suspended, ...server }: { id: string; name: string; suspended: boolean; worded?: boolean }) {
  const inCharge = useOptionalCluster()?.data?.role === 'admin';
  const { id } = server;
  const waking = usePowerOrders((orders) => orders[id]?.action === 'wake');
  const [woken, setWoken] = useState(false);
  const [was, setWas] = useState(waking);
  if (was !== waking) {
    setWas(waking);
    setWoken(was && !suspended);
  }
  useEffect(() => {
    if (!woken) return;
    const timer = window.setTimeout(() => setWoken(false), goodbye);
    return () => window.clearTimeout(timer);
  }, [woken]);
  return inCharge && (suspended || waking || woken) ? <PowerButton {...server} waking={waking} woken={woken} /> : null;
}

function PowerButton({ id, name, worded, waking, woken }: { id: string; name: string; worded?: boolean; waking: boolean; woken: boolean }) {
  const themed = useThemed();
  if (!useAppContext().user?.operator) return null;
  const wake = () => {
    if (!waking && !woken) orderPower(id, 'wake').catch((error: Error) => toast.error(error.message));
  };
  if (themed || worded)
    return woken ? null : (
      <Button type="button" loading={waking && !themed} disabled={waking} onClick={wake} aria-label={`Wake ${name}`}>
        Wake
      </Button>
    );
  return (
    <button
      type="button"
      className="wake-server"
      data-state={woken ? 'woken' : waking ? 'waking' : 'asleep'}
      aria-label={waking ? `Waking ${name}` : `Wake ${name}`}
      aria-busy={waking || undefined}
      onClick={wake}
    >
      <svg viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <g>
          <path d="M14.77 13.18A15 15 0 1 0 33.23 13.18" pathLength={100} />
        </g>
        <path d="M24 7.5V23" />
      </svg>
    </button>
  );
}
